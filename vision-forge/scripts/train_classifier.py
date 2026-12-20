#!/usr/bin/env python3
# 轻量图像分类训练：numpy + OpenCV 实现 softmax 回归，并手写 ONNX（不依赖 onnx/torch）。
# 用法：python train_classifier.py <manifest.json>
# 进度与结果以 JSON Lines 输出到 stdout，供 Node 侧实时读取。
import json
import os
import struct
import sys
import time

import cv2
import numpy as np


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


# ---------- 最小 ONNX 编码器（只覆盖本模型需要的算子） ----------
def _varint(value):
    if value < 0:
        value += 1 << 64
    out = bytearray()
    while True:
        part = value & 0x7F
        value >>= 7
        if value:
            out.append(part | 0x80)
        else:
            out.append(part)
            return bytes(out)


def _key(field, wire):
    return _varint((field << 3) | wire)


def _bytes(field, data):
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return _key(field, 2) + _varint(len(raw)) + raw


def _int(field, value):
    return _key(field, 0) + _varint(int(value))


def _packed_int64(field, values):
    body = b"".join(_varint(int(v)) for v in values)
    return _key(field, 2) + _varint(len(body)) + body


def _packed_float(field, values):
    body = b"".join(struct.pack("<f", float(v)) for v in values)
    return _key(field, 2) + _varint(len(body)) + body


def _tensor(name, array, dims, dtype="float"):
    if dtype == "int64":
        body = _int(2, 7) + _packed_int64(1, dims) + _packed_int64(7, array.reshape(-1).tolist()) + _bytes(8, name)
    else:
        body = _int(2, 1) + _packed_int64(1, dims) + _packed_float(4, array.reshape(-1).tolist()) + _bytes(8, name)
    return body


def _value_info(name, shape):
    dims = b"".join(_bytes(1, _int(1, int(d))) for d in shape)
    tensor_type = _int(1, 1) + _bytes(2, dims)
    return _bytes(1, name) + _bytes(2, _bytes(1, tensor_type))


def _node(op, inputs, outputs, name, attrs=b""):
    body = b"".join(_bytes(1, item) for item in inputs)
    body += b"".join(_bytes(2, item) for item in outputs)
    body += _bytes(3, name) + _bytes(4, op) + attrs
    return body


def _attr_int(name, value):
    return _bytes(5, _bytes(1, name) + _int(20, 2) + _int(3, int(value)))


def write_onnx(path, weight, bias, input_size, classes):
    d = int(weight.shape[0])
    k = int(weight.shape[1])
    shape = np.array([1, d], np.int64)
    nodes = [
        _node("Reshape", ["input", "shape"], ["flat"], "reshape"),
        _node("MatMul", ["flat", "W"], ["matmul"], "matmul"),
        _node("Add", ["matmul", "b"], ["logits"], "add"),
        _node("Softmax", ["logits"], ["probabilities"], "softmax", _attr_int("axis", 1)),
    ]
    graph = (
        b"".join(_bytes(1, n) for n in nodes)
        + _bytes(2, "vf_classifier")
        + _bytes(5, _tensor("W", weight, [d, k]))
        + _bytes(5, _tensor("b", bias, [k]))
        + _bytes(5, _tensor("shape", shape, [2], "int64"))
        + _bytes(11, _value_info("input", [1, 3, input_size, input_size]))
        + _bytes(12, _value_info("probabilities", [1, len(classes)]))
    )
    model = _int(1, 7) + _bytes(2, "vision-forge-trainer") + _bytes(7, graph) + _bytes(8, _bytes(1, "") + _int(2, 13))
    with open(path, "wb") as fh:
        fh.write(model)


# ---------- 数据与训练 ----------
def load_image(path, size):
    im = cv2.imread(path, cv2.IMREAD_COLOR)
    if im is None:
        raise ValueError("图片无法解码：" + path)
    im = cv2.resize(im, (size, size), interpolation=cv2.INTER_AREA)
    rgb = cv2.cvtColor(im, cv2.COLOR_BGR2RGB)
    return rgb.astype(np.float32) / 255.0


def softmax(logits):
    shifted = logits - logits.max(axis=1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=1, keepdims=True)


def predict(model, x):
    return np.argmax(x @ model["W"] + model["b"], axis=1)


def metrics(y_true, y_pred, class_count):
    matrix = np.zeros((class_count, class_count), dtype=np.int64)
    for t, p in zip(y_true, y_pred):
        matrix[int(t), int(p)] += 1
    accuracy = float(np.mean(np.asarray(y_true) == np.asarray(y_pred))) if len(y_true) else 0.0
    per_class = []
    recalls = []
    for i in range(class_count):
        tp = int(matrix[i, i])
        support = int(matrix[i, :].sum())
        predicted = int(matrix[:, i].sum())
        precision = tp / predicted if predicted else 0.0
        recall = tp / support if support else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        recalls.append(recall)
        per_class.append({"index": i, "precision": round(precision, 4), "recall": round(recall, 4),
                          "f1": round(f1, 4), "support": support})
    return {
        "accuracy": round(accuracy, 4),
        "macroRecall": round(float(np.mean(recalls)) if recalls else 0.0, 4),
        "matrix": matrix.tolist(),
        "perClass": per_class
    }


def stratified_split(labels, ratio, seed):
    rng = np.random.default_rng(seed)
    train, val = [], []
    for cls in sorted(set(labels.tolist())):
        idx = np.where(labels == cls)[0]
        rng.shuffle(idx)
        n_val = int(round(len(idx) * ratio))
        if len(idx) >= 3:
            n_val = max(1, min(n_val, len(idx) - 1))
        else:
            n_val = 0
        val.extend(idx[:n_val].tolist())
        train.extend(idx[n_val:].tolist())
    return np.array(sorted(train), dtype=np.int64), np.array(sorted(val), dtype=np.int64)


def main():
    if len(sys.argv) < 2:
        raise SystemExit("缺少 manifest 路径")
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        req = json.load(fh)

    classes = req["classes"]
    samples = req["samples"]
    input_size = int(req.get("inputSize") or 48)
    epochs = max(10, min(2000, int(req.get("epochs") or 120)))
    lr = float(req.get("lr") or 0.03)
    split = max(0.05, min(0.5, float(req.get("split") or 0.2)))
    seed = int(req.get("seed") or 42)
    output = req["output"]
    meta_path = req["meta"]
    class_count = len(classes)

    if class_count < 2:
        raise ValueError("训练至少需要 2 个类别")
    if len(samples) < class_count * 2:
        raise ValueError("每个类别至少需要 2 张已标注图片（当前 %d 张 / %d 类）" % (len(samples), class_count))

    emit({"type": "stage", "stage": "load", "message": "正在读取图片…", "total": len(samples)})
    images, labels = [], []
    for i, item in enumerate(samples):
        images.append(load_image(item["path"], input_size))
        labels.append(int(item["label"]))
        if (i + 1) % 10 == 0:
            emit({"type": "progress", "epoch": 0, "epochs": epochs, "percent": round((i + 1) / len(samples) * 8, 1),
                  "message": "正在读取图片 %d/%d" % (i + 1, len(samples))})
    x_all = np.stack(images).transpose(0, 3, 1, 2).reshape(len(images), -1)
    y_all = np.asarray(labels, dtype=np.int64)

    train_idx, val_idx = stratified_split(y_all, split, seed)
    if len(train_idx) == 0:
        raise ValueError("训练集为空，请增加已标注图片")
    x_train, y_train = x_all[train_idx], y_all[train_idx]
    x_val, y_val = (x_all[val_idx], y_all[val_idx]) if len(val_idx) else (x_all, y_all)

    mean = x_train.mean(axis=0)
    std = x_train.std(axis=0)
    std[std < 1e-4] = 1e-4
    x_train_n = (x_train - mean) / std
    x_val_n = (x_val - mean) / std

    # 类别不平衡时按频率反比加权，避免少数类被忽略。
    counts = np.bincount(y_train, minlength=class_count).astype(np.float32)
    class_weight = np.where(counts > 0, counts.sum() / (class_count * np.maximum(counts, 1)), 0.0).astype(np.float32)

    rng = np.random.default_rng(seed)
    weight = (rng.normal(0, 0.01, size=(x_train_n.shape[1], class_count))).astype(np.float32)
    bias = np.zeros(class_count, dtype=np.float32)
    m_w = np.zeros_like(weight)
    v_w = np.zeros_like(weight)
    m_b = np.zeros_like(bias)
    v_b = np.zeros_like(bias)
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    l2 = float(req.get("l2") or 1e-3)

    emit({"type": "stage", "stage": "train", "message": "开始训练…", "trainSamples": int(len(train_idx)), "valSamples": int(len(val_idx))})
    started = time.time()
    best = {"accuracy": -1.0, "epoch": 0, "weight": weight.copy(), "bias": bias.copy()}
    last_loss = 0.0
    for epoch in range(1, epochs + 1):
        logits = x_train_n @ weight + bias
        probs = softmax(logits)
        onehot = np.zeros_like(probs)
        onehot[np.arange(len(y_train)), y_train] = 1.0
        sample_w = class_weight[y_train][:, None]
        loss = -np.sum(sample_w * onehot * np.log(np.clip(probs, 1e-9, 1.0))) / max(1.0, float(sample_w.sum()))
        loss += 0.5 * l2 * float(np.sum(weight * weight))
        grad_logits = (probs - onehot) * sample_w / max(1.0, float(sample_w.sum()))
        grad_w = x_train_n.T @ grad_logits + l2 * weight
        grad_b = grad_logits.sum(axis=0)

        m_w = beta1 * m_w + (1 - beta1) * grad_w
        v_w = beta2 * v_w + (1 - beta2) * (grad_w * grad_w)
        m_b = beta1 * m_b + (1 - beta1) * grad_b
        v_b = beta2 * v_b + (1 - beta2) * (grad_b * grad_b)
        mw_hat = m_w / (1 - beta1 ** epoch)
        vw_hat = v_w / (1 - beta2 ** epoch)
        mb_hat = m_b / (1 - beta1 ** epoch)
        vb_hat = v_b / (1 - beta2 ** epoch)
        weight -= lr * mw_hat / (np.sqrt(vw_hat) + eps)
        bias -= lr * mb_hat / (np.sqrt(vb_hat) + eps)
        last_loss = float(loss)

        if epoch == 1 or epoch % max(1, epochs // 20) == 0 or epoch == epochs:
            train_acc = float(np.mean(predict({"W": weight, "b": bias}, x_train_n) == y_train))
            val_acc = float(np.mean(predict({"W": weight, "b": bias}, x_val_n) == y_val))
            if val_acc >= best["accuracy"]:
                best = {"accuracy": val_acc, "epoch": epoch, "weight": weight.copy(), "bias": bias.copy()}
            emit({
                "type": "progress", "epoch": epoch, "epochs": epochs,
                "percent": round(epoch / epochs * 100, 1),
                "loss": round(last_loss, 5),
                "trainAccuracy": round(train_acc, 4), "valAccuracy": round(val_acc, 4),
                "elapsedMs": int((time.time() - started) * 1000)
            })

    # 用验证集最优轮次导出；验证集为空时回退到最后一轮。
    weight, bias = best["weight"], best["bias"]
    train_pred = predict({"W": weight, "b": bias}, x_train_n)
    val_pred = predict({"W": weight, "b": bias}, x_val_n)
    train_metrics = metrics(y_train, train_pred, class_count)
    val_metrics = metrics(y_val, val_pred, class_count)
    used = val_metrics if len(val_idx) else train_metrics
    for i, cls in enumerate(classes):
        cls.update(used["perClass"][i])

    # 把标准化折进线性层，ONNX 输入直接是 /255 的 RGB 像素。
    weight_raw = (weight / std[:, None]).astype(np.float32)
    bias_raw = (bias - (weight * (mean / std)[:, None]).sum(axis=0)).astype(np.float32)
    os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
    write_onnx(output, weight_raw, bias_raw, input_size, classes)

    meta = {
        "task": "classification", "model": os.path.basename(output),
        "inputSize": input_size, "preprocessing": "RGB /255, NCHW",
        "classes": [{"id": c["id"], "name": c["name"], "color": c.get("color")} for c in classes],
        "metrics": {
            "accuracy": val_metrics["accuracy"] if len(val_idx) else train_metrics["accuracy"],
            "valAccuracy": val_metrics["accuracy"] if len(val_idx) else None,
            "trainAccuracy": train_metrics["accuracy"],
            "macroRecall": used["macroRecall"],
            "loss": round(last_loss, 5)
        },
        "confusionMatrix": used["matrix"],
        "classMetrics": used["perClass"],
        "samples": len(samples), "trainSamples": int(len(train_idx)), "valSamples": int(len(val_idx)),
        "epochs": epochs, "bestEpoch": best["epoch"], "lr": lr, "split": split,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "durationMs": int((time.time() - started) * 1000)
    }
    with open(meta_path, "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)

    emit({
        "type": "result", "output": output, "meta": meta_path,
        "metrics": meta["metrics"], "confusionMatrix": used["matrix"],
        "classMetrics": used["perClass"], "classes": meta["classes"],
        "samples": len(samples), "trainSamples": int(len(train_idx)), "valSamples": int(len(val_idx)),
        "bestEpoch": best["epoch"], "durationMs": meta["durationMs"]
    })


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - 训练失败必须原样回传，前端才能看到原因
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
