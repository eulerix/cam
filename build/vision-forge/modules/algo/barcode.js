// 条码容错：校验位验证、单字符误读修复、邻位互换修复、多次解码结果投票合并。
// 背景：一维码在低对比度/污损/反光时，解码器偶尔返回“长度正确但某位数字错”的结果；
// 直接采用会把错码流入 MES。EAN-13/EAN-8/UPC-A/Code39 自带校验位，可以先验证再修复。
// 限制：不重新解码图像（图像解码仍由 pyzbar/OpenCV 完成），Code128 的 mod-103 校验需要符号值，文本层无法复核。
'use strict';

const CODE39_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%';

const SYMBOLOGY_ALIASES = {
  'ean13': 'EAN-13', 'ean-13': 'EAN-13', 'ean_13': 'EAN-13',
  'ean8': 'EAN-8', 'ean-8': 'EAN-8',
  'upca': 'UPC-A', 'upc-a': 'UPC-A', 'upc': 'UPC-A', 'upc_a': 'UPC-A',
  'code39': 'Code39', 'code-39': 'Code39', 'code_39': 'Code39',
  'code128': 'Code128', 'code-128': 'Code128', 'code_128': 'Code128'
};

const LENGTHS = { 'EAN-13': 13, 'EAN-8': 8, 'UPC-A': 12 };

function normalizeSymbology(value) {
  const key = String(value || '').toLowerCase().replace(/\s/g, '');
  return SYMBOLOGY_ALIASES[key] || String(value || '').trim();
}

function normalizeText(text, symbology) {
  let value = String(text == null ? '' : text).trim();
  const sym = normalizeSymbology(symbology);
  if (sym === 'EAN-13' || sym === 'EAN-8' || sym === 'UPC-A') return value.replace(/[^0-9]/g, '');
  if (sym === 'Code39') return value.replace(/\s+/g, ' ').toUpperCase();
  return value.replace(/[\u0000-\u001f]+/g, '');
}

// EAN/UPC 校验位：倒数第二位权重 3，依次 3/1 交替。
function eanCheckDigit(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const weight = (body.length - i) % 2 === 1 ? 3 : 1;
    sum += Number(body[i]) * weight;
  }
  return (10 - (sum % 10)) % 10;
}

function code39Value(char) {
  return CODE39_ALPHABET.indexOf(char);
}

function code39CheckChar(body) {
  let sum = 0;
  for (const char of body) {
    const value = code39Value(char);
    if (value < 0) return null;
    sum += value;
  }
  return CODE39_ALPHABET[sum % 43];
}

function validate(text, symbology) {
  const sym = normalizeSymbology(symbology);
  const value = normalizeText(text, sym);
  if (!value) return { valid: false, reason: 'empty', symbology: sym, text: value };
  if (sym === 'Code128') return { valid: null, reason: 'checksum-not-derivable', symbology: sym, text: value };
  if (LENGTHS[sym]) {
    if (!/^\d+$/.test(value)) return { valid: false, reason: 'non-digit', symbology: sym, text: value };
    if (value.length !== LENGTHS[sym]) {
      return { valid: false, reason: `length-${value.length}-expected-${LENGTHS[sym]}`, symbology: sym, text: value };
    }
    const body = value.slice(0, -1);
    const expected = eanCheckDigit(body);
    const actual = Number(value.slice(-1));
    return { valid: expected === actual, expected, actual, symbology: sym, text: value };
  }
  if (sym === 'Code39') {
    if (value.length < 2) return { valid: false, reason: 'too-short', symbology: sym, text: value };
    const expected = code39CheckChar(value.slice(0, -1));
    if (expected == null) return { valid: false, reason: 'invalid-character', symbology: sym, text: value };
    return { valid: expected === value.slice(-1), expected, actual: value.slice(-1), symbology: sym, text: value };
  }
  return { valid: null, reason: 'unsupported-symbology', symbology: sym, text: value };
}

function generateCheckChar(body, symbology) {
  const sym = normalizeSymbology(symbology);
  const value = normalizeText(body, sym);
  if (LENGTHS[sym]) return String(eanCheckDigit(value));
  if (sym === 'Code39') return code39CheckChar(value);
  return null;
}

const DIGITS = '0123456789';

/**
 * 尝试修复校验位不匹配的条码文本。
 * 支持两类常见误读：单字符替换、相邻字符互换。
 * @returns {{candidates:Array<{text:string,kind:string,digits:number,confidence:number}>, attempts:number}}
 */
function repair(text, symbology, options = {}) {
  const opts = { maxRepairDigits: 2, ...options };
  const sym = normalizeSymbology(symbology);
  const value = normalizeText(text, sym);
  const alphabet = LENGTHS[sym] ? DIGITS : CODE39_ALPHABET;
  const candidates = [];
  let attempts = 0;
  if (!value || sym === 'Code128' || !(LENGTHS[sym] || sym === 'Code39')) {
    return { candidates, attempts, symbology: sym, reason: 'unsupported' };
  }
  if (opts.maxRepairDigits < 1) return { candidates, attempts, symbology: sym, reason: 'repair-disabled' };

  for (let i = 0; i < value.length; i++) {
    for (const char of alphabet) {
      if (char === value[i]) continue;
      const next = value.slice(0, i) + char + value.slice(i + 1);
      attempts++;
      if (validate(next, sym).valid === true) {
        candidates.push({ text: next, kind: 'substitution', digits: 1, position: i, confidence: 0.8 });
      }
    }
  }
  for (let i = 0; i < value.length - 1; i++) {
    if (value[i] === value[i + 1]) continue;
    const next = value.slice(0, i) + value[i + 1] + value[i] + value.slice(i + 2);
    attempts++;
    if (validate(next, sym).valid === true) {
      candidates.push({ text: next, kind: 'transposition', digits: 1, position: i, confidence: 0.85 });
    }
  }
  // 两位误读只在单位修复无解时尝试，避免大量“另一个合法码”污染结果；
  // 一旦出现多个不同候选就标记为歧义，由上层降低置信度。
  if (!candidates.length && opts.maxRepairDigits >= 2) {
    for (let i = 0; i < value.length && candidates.length < 20; i++) {
      for (const ci of alphabet) {
        if (ci === value[i]) continue;
        for (let j = i + 1; j < value.length && candidates.length < 20; j++) {
          for (const cj of alphabet) {
            if (cj === value[j]) continue;
            attempts++;
            const next = value.slice(0, i) + ci + value.slice(i + 1, j) + cj + value.slice(j + 1);
            if (validate(next, sym).valid === true) {
              candidates.push({ text: next, kind: 'substitution', digits: 2, position: i, confidence: 0.55 });
            }
          }
        }
      }
    }
  }
  const unique = new Set(candidates.map(c => c.text));
  candidates.sort((a, b) => b.confidence - a.confidence);
  return {
    candidates, attempts, symbology: sym, ambiguous: unique.size > 1,
    reason: candidates.length ? 'repaired' : 'no-single-error-solution'
  };
}

/**
 * 合并多次解码结果：按文本分组投票，校验通过的组优先；
 * 无有效组时，把各次解码的修复候选放到一起投票，只有被多次解码共同支持的修复才被采纳。
 * 单次解码的单字符错误在 EAN/UPC 上通常存在多个“校验位合法”的修复解，
 * 因此绝不能凭第一次解码就改码——这是把错码流入 MES 的主要风险点。
 * @param {Array<{text:string,symbology?:string,confidence?:number}>} decodes
 */
function consolidate(decodes, options = {}) {
  const opts = { minConfidence: 0.6, repair: true, maxRepairDigits: 2, ...options };
  const list = (Array.isArray(decodes) ? decodes : [decodes]).filter(d => d && String(d.text || '').trim());
  if (!list.length) return null;
  const totalAttempts = list.length;
  const majority = Math.floor(totalAttempts / 2) + 1;
  const groups = new Map();
  for (const decode of list) {
    const sym = normalizeSymbology(decode.symbology || decode.type || 'unknown');
    const text = normalizeText(decode.text, sym);
    if (!text) continue;
    const key = `${sym}|${text}`;
    const check = validate(text, sym);
    const confidence = Math.max(0, Math.min(1, Number(decode.confidence ?? 0.7)));
    const group = groups.get(key) || { symbol: sym, text, votes: 0, confidenceSum: 0, valid: check.valid, check };
    group.votes += 1;
    group.confidenceSum += confidence;
    groups.set(key, group);
  }
  if (!groups.size) return null;
  const warnings = [];
  const allGroups = [...groups.values()];
  const groupScore = group => group.confidenceSum / group.votes + Math.min(0.15, (group.votes - 1) * 0.05);
  const toEntry = (group, valid) => {
    const score = groupScore(group) + (valid === true ? 0.2 : 0);
    return {
      text: group.text, symbology: group.symbol, votes: group.votes,
      valid, repaired: false, score, confidence: Math.min(1, Math.max(0, score))
    };
  };
  const validGroups = allGroups.filter(g => g.valid === true);
  const invalidGroups = allGroups.filter(g => g.valid === false);
  const unknownGroups = allGroups.filter(g => g.valid === null);
  const singleGroup = allGroups.length === 1 ? allGroups[0] : null;

  // 候选池：校验通过的解码 + 无效解码的修复候选，统一按支持次数投票。
  // 只有达到多数票（且修复候选至少 2 票）才采信，避免单次误读直接改码。
  const pool = new Map();
  const addCandidate = (text, payload) => {
    const item = pool.get(text) || { text, support: 0, weight: 0, valid: false, fromRepair: false, kind: null, digits: 0 };
    item.support += payload.support;
    item.weight += payload.weight || 0;
    item.valid = item.valid || payload.valid === true;
    if (payload.fromRepair) {
      item.fromRepair = true;
      item.kind = item.kind || payload.kind;
      item.digits = Math.max(item.digits, payload.digits || 1);
    }
    pool.set(text, item);
  };
  for (const group of validGroups) {
    addCandidate(group.text, { support: group.votes, weight: group.confidenceSum, valid: true });
  }
  if (opts.repair) {
    for (const group of invalidGroups) {
      const fixed = repair(group.text, group.symbol, { maxRepairDigits: opts.maxRepairDigits });
      if (!fixed.candidates.length) {
        warnings.push(`${group.text} 校验位不匹配，且无单字符错误解（尝试 ${fixed.attempts} 次）`);
        continue;
      }
      for (const candidate of fixed.candidates) {
        addCandidate(candidate.text, {
          support: group.votes, weight: group.confidenceSum,
          valid: true, fromRepair: true, kind: candidate.kind, digits: candidate.digits
        });
      }
    }
  }
  const ranked = [...pool.values()].sort((a, b) => b.support - a.support || (b.valid ? 1 : 0) - (a.valid ? 1 : 0) || b.weight - a.weight);
  const top = ranked[0] || null;
  const runnerUp = ranked[1] || null;
  const candidateTexts = ranked.slice(0, 5).map(c => c.text);
  // 必须达到多数票，且修复候选不能与第二候选同票（同票说明存在多个可行解，不能擅自改码）。
  const decisive = Boolean(top) && top.support >= majority && (!runnerUp || top.support > runnerUp.support);
  const acceptTop = decisive && (!top || !top.fromRepair || top.support >= 2);
  const singleValid = singleGroup && totalAttempts === 1 && (singleGroup.valid === true || singleGroup.valid === null);
  const dominantValid = validGroups.some(g => g.votes >= majority);
  // 无校验位的码制（Code128）只能看多次解码是否完全一致。
  const unknownAgreement = unknownGroups.some(g => g.votes >= majority);
  const symbol = (top && allGroups.find(g => g.text === top.text)?.symbol) || allGroups[0].symbol;

  let best;
  if ((acceptTop && (top.valid || top.support >= 2)) || singleValid || dominantValid || unknownAgreement) {
    if (top && (top.valid || top.fromRepair) && acceptTop) {
      const confidence = top.fromRepair
        ? Math.min(0.95, 0.55 + 0.15 * (top.support - 1))
        : Math.min(1, 0.9 + Math.min(0.1, (top.support - 1) * 0.03));
      best = {
        text: top.text, symbology: symbol, votes: top.support,
        valid: true, repaired: top.fromRepair, repairKind: top.kind || null, repairedDigits: top.digits || 0,
        score: confidence, confidence
      };
      if (top.fromRepair) {
        warnings.push(`校验位不匹配，${top.support} 次解码共同支持修复为 ${top.text}（${top.kind === 'transposition' ? '邻位互换' : '单字符误读'}）`);
      }
    } else if (singleGroup) {
      best = toEntry(singleGroup, singleGroup.valid);
      if (singleGroup.valid === null) warnings.push('该码制无法在文本层复核校验位，建议提高解码次数或改用 EAN/UPC');
    } else if (validGroups.length) {
      const dominant = validGroups.slice().sort((a, b) => b.votes - a.votes)[0];
      best = toEntry(dominant, true);
    } else {
      const dominant = unknownGroups.slice().sort((a, b) => b.votes - a.votes)[0];
      best = toEntry(dominant, null);
      warnings.push('该码制无法在文本层复核校验位，按多次解码一致性采信');
    }
  } else {
    // 证据不足：保留票数最高的原始解码，但明确标记不可信，绝不擅自改码。
    const source = allGroups.slice().sort((a, b) => b.votes - a.votes || groupScore(b) - groupScore(a))[0];
    best = toEntry(source, source.valid);
    best.candidates = candidateTexts;
    best.confidence = Math.min(best.confidence, Math.max(0, opts.minConfidence - 0.05));
    warnings.push(candidateTexts.length
      ? `校验位/多数票证据不足（候选 ${candidateTexts.length} 个，最高支持 ${top ? top.support : 0}/${totalAttempts}），保留原码并判为不可信`
      : '校验位不匹配且无法修复，条码判为不可信');
  }

  const belowThreshold = best.confidence < opts.minConfidence;
  if (belowThreshold) warnings.push(`综合置信度 ${best.confidence.toFixed(2)} 低于下限 ${opts.minConfidence}`);
  const trusted = best.valid === true ? !belowThreshold : (best.valid === null ? !belowThreshold : false);
  return {
    ...best,
    trusted,
    alternatives: allGroups
      .filter(g => g.text !== best.text)
      .map(g => ({ text: g.text, symbology: g.symbol, votes: g.votes, valid: g.valid })),
    warnings
  };
}

module.exports = {
  CODE39_ALPHABET, LENGTHS,
  normalizeSymbology, normalizeText, eanCheckDigit, code39CheckChar,
  validate, generateCheckChar, repair, consolidate
};
