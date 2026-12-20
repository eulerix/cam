/* 中文工业视觉工作台：相机 → 流程节点 → 检查器 → 画布/记录 */
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const SOURCE = { camera:'工业相机', upload:'上传图片', offline:'上传图片', sim:'仿真', simulation:'仿真', 'api-image':'接口图像', api:'接口图像' };
const REASONS = { diameter_out_of_tolerance:'直径超差', low_circularity:'圆形度不足', rect_out_of_tolerance:'宽高超差', requiredMissing:'缺少必检目标', forbiddenFound:'发现禁止目标', shapeMismatch:'轮廓不匹配' };
const fmtTime = v => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString('zh-CN',{hour12:false}); };

let recipes = [], curRecipe = null, opCatalog = [], opParams = {}, opChain = [];
let templateList = [];
let selected = { type:'camera', uid:null };
let currentFrame = null, currentFrameId = 0, currentFrameSession = null, latestRecord = null, lastRecordId = null;
let calibrations = [], activeCalibrationResolution = null, mainTargetsUnit = 'px';
let cameraSources = [], selectedCameraId = null, dragUid = null, roiDrag = null, dragOpId = null;
let nodeDrag = null, opSearchText = '', collapsedCategories = new Set(), layoutSeq = 0, lastCameraSignature = '';
let mjpegActive = false, viewingResult = false, previewing = false, previewPaused = false, autoRunning = false, autoWasRunning = false;
let previewRequestSeq = 0, previewTimer = null, galleryDecision = '', cameraScanTimer = null;
let lastSyncedCameraId = null, layoutState = { flowW:250, paramW:330, bottomH:240, libraryH:210, swapped:false, paramCollapsed:false };
let lastStats = null;
let classifierModels = [], dsListCache = [], dsCurrent = null, dsSelectedIds = new Set();
let dsActiveCategory = null, dsHistoryRecords = [], dsHistorySelected = new Set(), dsTrainJob = null, dsTrainTimer = null, dsTrainSelected = new Set();

/* ---------------- 深色/浅色主题 ---------------- */
function applyTheme(theme){
  const next=theme==='light'?'light':'dark';
  document.body.dataset.theme=next;
  const btn=$('btnTheme');
  if(btn){btn.textContent=next==='light'?'深色':'浅色';btn.title=next==='light'?'切换到深色主题':'切换到浅色主题';}
  try{localStorage.setItem('vf-theme',next);}catch{/* 本地存储不可用时仅当前会话生效 */}
}
(function initTheme(){
  let saved='dark';
  try{saved=localStorage.getItem('vf-theme')||'dark';}catch{/* ignore */}
  applyTheme(saved);
  if($('btnTheme'))$('btnTheme').onclick=()=>applyTheme(document.body.dataset.theme==='light'?'dark':'light');
})();

/* ---------------- 顶栏关键状态 ---------------- */
function setStatusChip(id, text, tone=''){
  const el=$(id); if(!el)return;
  el.classList.toggle('is-on', tone==='on');
  el.classList.toggle('is-run', tone==='run');
  el.classList.toggle('is-error', tone==='error');
  const label=el.querySelector('span'); if(label)label.textContent=text;
}
function updateHeaderStatus(){
  const connected=cameraSources.filter(c=>c.connected);
  if(connected.length){
    const c=connected[0];
    setStatusChip('hdrCamera',`相机 ${c.name||('#'+c.deviceId)} 在线`+(connected.length>1?` +${connected.length-1}`:''),'on');
  }else if(cameraSources.some(c=>c.status==='error')){
    setStatusChip('hdrCamera','相机连接异常','error');
  }else{
    setStatusChip('hdrCamera','相机未连接','');
  }
  setStatusChip('hdrRun',autoRunning?'连续执行中':'空闲',autoRunning?'run':'');
  if(lastStats){
    const total=Number(lastStats.last24h||0), ng=Number(lastStats.last24hNg||0);
    const rate=total?((total-ng)/total*100):null;
    const tone=rate==null?'':rate>=95?'on':rate<80?'error':'';
    setStatusChip('hdrYield',`24h 良率 ${rate==null?'-':rate.toFixed(1)+'%'}`,tone);
  }
}
async function refreshHeaderStats(){
  try{ lastStats=await api('/api/stats'); }catch{ return; }
  updateHeaderStatus();
}

async function api(url, opts = {}) {
  const r = await fetch(url, { headers:{ 'content-type':'application/json' }, ...opts });
  if (r.status === 401) { const next = encodeURIComponent(location.pathname + location.search); location.replace('/login?next=' + next); throw new Error('登录已失效，请重新登录'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || r.statusText); e.code=j.code; e.status=r.status; e.body=j; throw e; }
  return j;
}
const post = (url, body={}) => api(url,{method:'POST',body:JSON.stringify(body)});
function msg(id, text, tone=false) {
  const el=$(id); if(!el)return;
  el.textContent=text||'';
  el.dataset.tone = tone===true||tone==='ok' ? 'ok' : tone==='info' ? 'info' : 'warn';
}
function toast(text, tone='info', ms=3400){
  const host=$('toastHost'); if(!host||!text)return;
  const el=document.createElement('div'); el.className='toast '+tone; el.textContent=text;
  host.append(el); requestAnimationFrame(()=>el.classList.add('show'));
  setTimeout(()=>{ el.classList.remove('show'); setTimeout(()=>el.remove(),220); }, ms);
}
function sourceLabel(s){ return SOURCE[s] || s || '未知'; }
function currentRecipe(){ return recipes.find(r=>r.id===curRecipe) || null; }
function selectedOp(){ return opChain.find(o=>o._uid===selected.uid) || null; }
function ensureUids(){ opChain.forEach((o,i)=>{ if(!o._uid) o._uid = `op-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2,6)}`; }); }
function opName(o){ if(o?.type==='branch')return '条件分支'; if(o?.type==='endBranch')return '结束分支'; return (opCatalog.find(m=>m.id===o?.id)||{}).name || o?.id || '节点'; }
function unitOf(rec){ return rec?.measurement?.unit || (rec?.calibrated?'mm':'px'); }

/* ---------------- 停靠面板：拖拽缩放 / 左右交换 / 尺寸记忆 ---------------- */
function applyLayout(){
  const root=$('workspace');if(!root)return;
  const narrow=window.innerWidth<=920;
  const collapsed=Boolean(layoutState.paramCollapsed)&&!narrow;
  root.classList.toggle('swapped',layoutState.swapped&&!narrow);
  root.classList.toggle('param-collapsed',collapsed);
  $('paramPane')?.classList.toggle('is-collapsed',collapsed);
  const rail=$('paramRail');if(rail)rail.hidden=!collapsed;
  root.style.setProperty('--flow-w',Math.max(190,Math.min(layoutState.flowW,window.innerWidth-560))+'px');
  root.style.setProperty('--param-w',Math.max(280,Math.min(layoutState.paramW,window.innerWidth-500))+'px');
  const bottomLimit=window.innerHeight<820?190:window.innerHeight-330;
  root.style.setProperty('--bottom-h',Math.max(130,Math.min(layoutState.bottomH,bottomLimit))+'px');
  const lib=$('operatorLibrary');if(lib)lib.style.flexBasis=Math.max(110,Math.min(layoutState.libraryH,window.innerHeight-300))+'px';
  try{localStorage.setItem('vision-layout-v1',JSON.stringify(layoutState));}catch{}
  requestAnimationFrame(drawFlowWires);
}
function initLayout(){
  try{const saved=JSON.parse(localStorage.getItem('vision-layout-v1')||'null');if(saved&&typeof saved==='object')Object.assign(layoutState,saved);}catch{}
  const root=$('workspace');
  const bindCol=(id,side)=>{
    const h=$(id);if(!h)return;
    h.addEventListener('pointerdown',ev=>{
      if(window.innerWidth<=920)return;
      ev.preventDefault();try{h.setPointerCapture(ev.pointerId);}catch{}
      const startX=ev.clientX,start={...layoutState};
      const move=e=>{
        const dx=e.clientX-startX;
        if(side==='left')layoutState.flowW=Math.max(190,Math.min(520,start.flowW+(layoutState.swapped?-dx:dx)));
        else layoutState.paramW=Math.max(280,Math.min(620,start.paramW+(layoutState.swapped?dx:-dx)));
        applyLayout();
      };
      const up=()=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',up);document.body.classList.remove('resizing');applyLayout();};
      h.addEventListener('pointermove',move);h.addEventListener('pointerup',up);document.body.classList.add('resizing');
    });
  };
  bindCol('resizeLeft','left');bindCol('resizeRight','right');
  const bindRow=(id,key,min,max)=>{
    const h=$(id);if(!h)return;
    h.addEventListener('pointerdown',ev=>{
      ev.preventDefault();try{h.setPointerCapture(ev.pointerId);}catch{}
      const startY=ev.clientY,start=layoutState[key];
      const move=e=>{layoutState[key]=Math.max(min,Math.min(max,start+(key==='bottomH'?startY-e.clientY:e.clientY-startY)));applyLayout();};
      const up=()=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',up);document.body.classList.remove('resizing');applyLayout();};
      h.addEventListener('pointermove',move);h.addEventListener('pointerup',up);document.body.classList.add('resizing');
    });
  };
  bindRow('resizeBottom','bottomH',120,520);bindRow('resizeLibrary','libraryH',110,520);
  $('btnSwapPanes').onclick=()=>{layoutState.swapped=!layoutState.swapped;applyLayout();};
  $('btnCollapseParam')?.addEventListener('click',()=>{layoutState.paramCollapsed=true;applyLayout();});
  $('paramRail')?.addEventListener('click',()=>{layoutState.paramCollapsed=false;applyLayout();});
  $('resizeRight')?.addEventListener('dblclick',()=>{layoutState.paramCollapsed=!layoutState.paramCollapsed;applyLayout();});
  window.addEventListener('resize',applyLayout);
  applyLayout();
}
initLayout();

/* ---------------- 右侧检查器模块：拖拽排序 / 隐藏恢复 / 折叠 ---------------- */
const MODULE_STORAGE='vision-modules-v1';
const MODULE_BODIES={camera:$('inspectorCamera'),recipe:$('inspectorRecipe'),tools:$('inspectorTools')};
const MODULE_TYPES={inspectorCamera:'camera',inspectorRecipe:'recipe',inspectorTools:'tools'};
let modulePrefs=(()=>{
  const empty=()=>({order:[],hidden:[],collapsed:[]});
  try{
    const raw=JSON.parse(localStorage.getItem(MODULE_STORAGE)||'{}');
    const fix=v=>({order:Array.isArray(v?.order)?v.order:[],hidden:Array.isArray(v?.hidden)?v.hidden:[],collapsed:Array.isArray(v?.collapsed)?v.collapsed:[]});
    return {camera:fix(raw.camera),recipe:fix(raw.recipe),tools:fix(raw.tools),operator:empty()};
  }catch{ return {camera:{order:[],hidden:[],collapsed:[]},recipe:{order:[],hidden:[],collapsed:[]},tools:{order:[],hidden:[],collapsed:[]}}; }
})();
let dragModule=null;
function moduleSections(type){ const body=MODULE_BODIES[type]; return body?[...body.children].filter(el=>el.classList?.contains('param-section')):[]; }
function moduleSection(id){ return document.querySelector(`.param-section[data-module="${CSS.escape(String(id))}"]`); }
function moduleTypeOf(section){ return MODULE_TYPES[section?.closest('.inspector-body')?.id]||selected.type; }
function modulePrefsFor(type){ if(!modulePrefs[type])modulePrefs[type]={order:[],hidden:[],collapsed:[]}; return modulePrefs[type]; }
function saveModulePrefs(){ try{localStorage.setItem(MODULE_STORAGE,JSON.stringify(modulePrefs));}catch{} }
function clearDropMarks(){ document.querySelectorAll('.param-section.drop-before,.param-section.drop-after,.module-drop-active').forEach(el=>el.classList.remove('drop-before','drop-after','module-drop-active')); }
function moduleTitle(section){ return section?.dataset.title||section?.querySelector('.param-section-title')?.textContent?.trim()||section?.dataset.module||'模块'; }
function withStableModuleScroll(section,mutate){
  const body=section?.closest('.inspector-body');
  const beforeHeight=section?.offsetHeight||0, scrollTop=body?.scrollTop||0;
  const bodyTop=body?.getBoundingClientRect().top??0;
  const above=Boolean(body)&&section.getBoundingClientRect().top<bodyTop;
  mutate();
  if(body&&above){
    const delta=beforeHeight-(section.offsetHeight||0);
    body.scrollTop=Math.max(0,scrollTop-delta);
  }
}
function applyModulePrefs(type){
  const body=MODULE_BODIES[type]; if(!body)return;
  const savedScroll=body.scrollTop;
  const prefs=modulePrefsFor(type), sections=moduleSections(type);
  const original=new Map(sections.map((s,i)=>[s.dataset.module,i]));
  const rank=id=>{ const i=prefs.order.indexOf(id); return i<0?1000+(original.get(id)??0):i; };
  sections.sort((a,b)=>rank(a.dataset.module)-rank(b.dataset.module)).forEach(s=>body.append(s));
  sections.forEach(s=>{
    const id=s.dataset.module;
    s.hidden=prefs.hidden.includes(id);
    const collapsed=prefs.collapsed.includes(id);
    s.classList.toggle('is-collapsed',collapsed);
    const caret=s.querySelector('.module-collapse'); if(caret)caret.textContent=collapsed?'▸':'▾';
  });
  body.scrollTop=savedScroll;
}
function persistModulePrefs(type){
  const prefs=modulePrefsFor(type), sections=moduleSections(type);
  prefs.order=sections.map(s=>s.dataset.module);
  prefs.hidden=sections.filter(s=>s.hidden).map(s=>s.dataset.module);
  prefs.collapsed=sections.filter(s=>s.classList.contains('is-collapsed')).map(s=>s.dataset.module);
  saveModulePrefs();
}
function ensureModuleTools(section){
  const title=section.querySelector('.param-section-title');
  if(!title||title.querySelector('.module-tools'))return;
  const tools=document.createElement('span');tools.className='module-tools';
  const drag=document.createElement('span');drag.className='module-drag';drag.draggable=true;drag.textContent='⠿';drag.title='拖动调整模块顺序';drag.setAttribute('role','button');drag.setAttribute('aria-label','拖动调整模块顺序');
  const collapse=document.createElement('button');collapse.type='button';collapse.className='module-collapse';collapse.textContent='▾';collapse.title='折叠 / 展开此模块';
  const hide=document.createElement('button');hide.type='button';hide.className='module-hide';hide.textContent='×';hide.title='隐藏此模块（可从“模块”按钮中拖回）';
  tools.append(drag,collapse,hide);title.append(tools);
  drag.addEventListener('dragstart',ev=>{
    const type=moduleTypeOf(section);
    dragModule={type,id:section.dataset.module,from:'panel'};
    section.classList.add('dragging');
    try{ev.dataTransfer.effectAllowed='move';ev.dataTransfer.setData('text/plain','module:'+section.dataset.module);ev.dataTransfer.setDragImage(section,24,20);}catch{}
  });
  drag.addEventListener('dragend',()=>{ section.classList.remove('dragging');dragModule=null;clearDropMarks(); });
  collapse.addEventListener('click',ev=>{
    ev.stopPropagation();
    const type=moduleTypeOf(section);
    withStableModuleScroll(section,()=>{
      section.classList.toggle('is-collapsed');
      collapse.textContent=section.classList.contains('is-collapsed')?'▸':'▾';
    });
    persistModulePrefs(type);
  });
  hide.addEventListener('click',ev=>{
    ev.stopPropagation();
    const type=moduleTypeOf(section);
    withStableModuleScroll(section,()=>{
      section.hidden=true;section.classList.remove('is-collapsed');
    });
    persistModulePrefs(type);renderModuleTray();
    toast('已隐藏模块：'+moduleTitle(section)+'（可在“模块”中恢复）','info');
  });
}
function restoreModule(type,id){
  const section=moduleSection(id); if(!section)return;
  withStableModuleScroll(section,()=>{section.hidden=false;});
  const prefs=modulePrefsFor(type);
  prefs.hidden=prefs.hidden.filter(x=>x!==id);
  persistModulePrefs(type);applyModulePrefs(type);renderModuleTray();
  toast('已恢复模块：'+moduleTitle(section),'ok');
}
function renderModuleTray(){
  const box=$('moduleTrayList'); if(!box)return;
  const type=selected.type, body=MODULE_BODIES[type];
  box.replaceChildren();
  if(!body){ const hint=document.createElement('div');hint.className='hint';hint.textContent='当前检查器没有可管理的模块';box.append(hint);return; }
  const hidden=moduleSections(type).filter(s=>s.hidden);
  if(!hidden.length){ const hint=document.createElement('div');hint.className='hint';hint.textContent='所有模块均已显示。可用模块标题右侧的 × 隐藏。';box.append(hint);return; }
  hidden.forEach(section=>{
    const chip=document.createElement('div');chip.className='module-chip';chip.draggable=true;chip.dataset.module=section.dataset.module;
    chip.innerHTML='<span class="chip-grip">⠿</span><span class="chip-name"></span><span class="chip-add">拖入或点击恢复</span>';
    chip.querySelector('.chip-name').textContent=moduleTitle(section);
    chip.addEventListener('dragstart',ev=>{
      dragModule={type,id:section.dataset.module,from:'tray'};
      chip.classList.add('dragging');
      try{ev.dataTransfer.effectAllowed='move';ev.dataTransfer.setData('text/plain','module:'+section.dataset.module);}catch{}
    });
    chip.addEventListener('dragend',()=>{ chip.classList.remove('dragging');dragModule=null;clearDropMarks(); });
    chip.addEventListener('click',()=>restoreModule(type,section.dataset.module));
    box.append(chip);
  });
}
Object.entries(MODULE_BODIES).forEach(([type,body])=>{
  if(!body)return;
  moduleSections(type).forEach(ensureModuleTools);
  body.addEventListener('dragover',ev=>{
    if(!dragModule||dragModule.type!==type)return;
    ev.preventDefault();
    if(ev.dataTransfer)ev.dataTransfer.dropEffect='move';
    const target=ev.target.closest?.('.param-section');
    clearDropMarks();
    if(target&&body.contains(target)&&!target.hidden){
      const rect=target.getBoundingClientRect();
      target.classList.add(ev.clientY<rect.top+rect.height/2?'drop-before':'drop-after');
    }else body.classList.add('module-drop-active');
  });
  body.addEventListener('dragleave',ev=>{ if(!body.contains(ev.relatedTarget))clearDropMarks(); });
  body.addEventListener('drop',ev=>{
    if(!dragModule||dragModule.type!==type)return;
    ev.preventDefault();
    const moving=moduleSection(dragModule.id); if(!moving)return;
    const target=ev.target.closest?.('.param-section');
    const prefs=modulePrefsFor(type);
    prefs.hidden=prefs.hidden.filter(id=>id!==dragModule.id);
    moving.hidden=false;
    if(target&&target!==moving&&body.contains(target)&&!target.hidden){
      const rect=target.getBoundingClientRect();
      if(ev.clientY<rect.top+rect.height/2)target.before(moving);else target.after(moving);
    }else body.append(moving);
    dragModule=null;clearDropMarks();
    persistModulePrefs(type);applyModulePrefs(type);renderModuleTray();
  });
  applyModulePrefs(type);
});
$('btnModuleTray')?.addEventListener('click',ev=>{
  ev.stopPropagation();
  const tray=$('moduleTray'); if(!tray)return;
  tray.hidden=!tray.hidden;
  if(!tray.hidden)renderModuleTray();
});
$('btnModuleTrayClose')?.addEventListener('click',ev=>{ ev.stopPropagation();$('moduleTray').hidden=true; });
document.addEventListener('click',ev=>{
  const tray=$('moduleTray');
  if(tray&&!tray.hidden&&!ev.target.closest('#moduleTray')&&!ev.target.closest('#btnModuleTray'))tray.hidden=true;
});

/* ---------------- 顶部菜单 / 页签 ---------------- */
document.querySelectorAll('.menu-button').forEach(btn=>{
  btn.onclick = ev => {
    ev.stopPropagation();
    const id = 'menu-' + btn.dataset.menu;
    document.querySelectorAll('.menu-pop').forEach(p=>{ if(p.id!==id)p.hidden=true; });
    const pop=$(id); if(pop) pop.hidden=!pop.hidden;
  };
});
document.addEventListener('click',()=>document.querySelectorAll('.menu-pop').forEach(p=>p.hidden=true));
document.querySelectorAll('[data-inspector]').forEach(b=>b.addEventListener('click',()=>selectInspector(b.dataset.inspector)));
document.querySelectorAll('[data-click]').forEach(b=>b.addEventListener('click',()=>{ const el=$(b.dataset.click); if(el && !el.disabled) el.click(); }));
document.querySelectorAll('.bottom-tab[data-bottom]').forEach(b=>b.addEventListener('click',ev=>{ev.stopPropagation();switchBottom(b.dataset.bottom);}));
document.querySelectorAll('[data-open-bottom]').forEach(b=>b.addEventListener('click',()=>switchBottom(b.dataset.openBottom)));
function switchBottom(name){
  document.querySelectorAll('.bottom-tab').forEach(t=>t.classList.toggle('active',t.dataset.bottom===name));
  document.querySelectorAll('.bottom-page').forEach(p=>{p.hidden=p.dataset.page!==name;});
  if(name==='gallery') loadGallery();
  if(name==='stats') refreshStats();
}
$('btnPlcOpen').onclick=()=>{ $('plcModal').hidden=false; };
$('btnPlcClose').onclick=()=>{ $('plcModal').hidden=true; };
$('plcModal').onclick=e=>{ if(e.target===$('plcModal')) $('plcModal').hidden=true; };
$('btnCloseModal').onclick=()=>{ $('detailModal').hidden=true; };
$('detailModal').onclick=e=>{ if(e.target===$('detailModal')) $('detailModal').hidden=true; };

/* ---------------- 检查器选择 ---------------- */
function selectInspector(type, uid=null){
  selected={type,uid};
  const map={camera:'inspectorCamera',recipe:'inspectorRecipe',operator:'inspectorOperator',tools:'inspectorTools'};
  Object.entries(map).forEach(([k,id])=>{ $(id).hidden = k!==type; });
  const moduleBtn=$('btnModuleTray');
  if(moduleBtn){
    const hasModules=Boolean(MODULE_BODIES[type]);
    moduleBtn.hidden=!hasModules;
    if(!hasModules)$('moduleTray').hidden=true;
    else if(!$('moduleTray').hidden)renderModuleTray();
  }
  document.querySelectorAll('.flow-node').forEach(n=>n.classList.toggle('selected', n.dataset.uid===uid && type==='operator'));
  $('recipeNode')?.classList.toggle('selected',type==='recipe');
  const titles={camera:['相机属性','图像源 / 分辨率 / 焦距'],recipe:['方案属性','判定、区域与标定'],tools:['智能识别','模型工具'],operator:[opName(selectedOp()),'算子参数与区域']};
  const t=titles[type]||titles.camera;
  $('inspectorTitle').textContent=t[0]; $('inspectorSub').textContent=t[1];
  if(type==='operator') renderOperatorInspector();
  if(type==='camera') { renderCameraList(true); renderCameraInspector(); }
  if(type==='operator') schedulePreview(true);
  if(type!=='operator') { previewRequestSeq++; previewing=false; }
}
if($('recipeNode'))$('recipeNode').onclick=()=>selectInspector('recipe');

/* ---------------- 方案与算子目录 ---------------- */
async function loadOperators(){
  try{
    const data=await api('/api/operators'); opCatalog=data.operators||[]; opParams=data.params||{};
    renderOperatorLibrary();
  }catch(e){ $('opSummary').textContent='算子目录加载失败：'+e.message; }
}
async function loadRecipes(){
  recipes=await api('/api/recipes');
  if(!recipes.length) throw new Error('没有可用方案');
  if(!recipes.find(r=>r.id===curRecipe)) curRecipe=recipes[0].id;
  const sel=$('recipeSel'); sel.replaceChildren(...recipes.map(r=>new Option(r.name,r.id))); sel.value=curRecipe;
  fillRecipeForm(currentRecipe());
}
$('recipeSel').onchange=()=>{ curRecipe=$('recipeSel').value; fillRecipeForm(currentRecipe()); renderFlowTree(); selectInspector('recipe'); };
function setRecipeState(text,tone=''){
  const el=$('recipeState'); if(!el)return;
  el.textContent=text||''; el.dataset.tone=tone;
}
function fillRecipeForm(r){
  if(!r)return;
  $('f_name').value=r.name||''; $('f_threshold').value=r.threshold??115; $('f_targetDiameter').value=r.targetDiameter??120;
  $('f_tolerance').value=r.tolerance??18; $('f_minArea').value=r.minArea??20; $('f_maxArea').value=r.maxArea??12000;
  $('f_rejectArea').value=r.rejectArea??420; $('f_exposure').value=r.exposure??12000; $('f_pixelScale').value=r.pixelScale??1;
  $('f_targetUnit').value=r.targetUnit==='mm'?'mm':'px'; mainTargetsUnit=$('f_targetUnit').value;
  $('f_calibrated').checked=r.calibrated===true; $('f_calibrated').dataset.calibrationId=r.calibrationId||'';
  activeCalibrationResolution=r.calibrationResolution||null;
  const roi=r.roi||{}; $('f_roiX').value=roi.x||0; $('f_roiY').value=roi.y||0; $('f_roiWidth').value=roi.width||0; $('f_roiHeight').value=roi.height||0;
  opChain=JSON.parse(JSON.stringify(r.operators||[])); ensureUids();
  const positions=r.flowLayout?.positions||{};
  opChain.forEach((o,i)=>{ if(!o.position&&positions[o._uid])o.position=positions[o._uid]; if(!o.position)o.position={x:18,y:104+i*76}; });
  (r.flowLayout?.cameraPositions&&cameraSources.length?cameraSources:[]).forEach(c=>{ const p=r.flowLayout.cameraPositions[c.id]; if(p&&Number.isFinite(Number(p.x))&&Number.isFinite(Number(p.y)))c.position=p; });
  if($('recipeNodeName'))$('recipeNodeName').textContent=r.name||'检测方案';
  setRecipeState(r.id?'已加载当前方案':'新方案未保存',r.id?'':'warn');
  renderFlowTree();
}
function recipePayload(){
  syncChainOrderToLayout();
  const roi={x:$('f_roiX').value,y:$('f_roiY').value,width:$('f_roiWidth').value,height:$('f_roiHeight').value};
  const operators=opChain.map(o=>({...o,id:o.id,_uid:o._uid}));
  return { id:curRecipe||undefined, name:$('f_name').value, flowLayout:{positions:Object.fromEntries(opChain.map(o=>[o._uid,o.position])),cameraPositions:Object.fromEntries(cameraSources.map(c=>[c.id,c.position||null]))}, threshold:$('f_threshold').value, targetDiameter:$('f_targetDiameter').value,
    tolerance:$('f_tolerance').value, minArea:$('f_minArea').value, maxArea:$('f_maxArea').value, rejectArea:$('f_rejectArea').value,
    exposure:$('f_exposure').value, pixelScale:$('f_pixelScale').value, unit:$('f_calibrated').checked?'mm':'px', calibrated:$('f_calibrated').checked,
    targetUnit:$('f_targetUnit').value, calibrationId:$('f_calibrated').dataset.calibrationId||null,
    calibrationResolution:$('f_calibrated').checked?activeCalibrationResolution:null, roi,
    operators };
}
$('btnSaveRecipe').onclick=async()=>{
  try{
    const body=recipePayload();
    if(body.targetUnit==='mm'&&!body.calibrated) throw new Error('毫米判定前必须启用可信标定；否则请使用像素判定');
    const r=await post('/api/recipes',body); curRecipe=r.id; await loadRecipes(); msg('recipeMsg','方案已保存',true);
    setRecipeState('已保存 '+new Date().toLocaleTimeString('zh-CN',{hour12:false}),'ok');toast('方案已保存：'+(body.name||'未命名'),'ok');
  }catch(e){ msg('recipeMsg',e.message); toast('方案保存失败：'+e.message,'error'); }
};
$('btnNew').onclick=()=>{ curRecipe=null; opChain=[]; fillRecipeForm({name:'新方案',threshold:115,targetDiameter:120,tolerance:18,minArea:20,maxArea:12000,rejectArea:420,exposure:12000,pixelScale:1,targetUnit:'px',roi:null,operators:[]}); setRecipeState('新方案未保存','warn'); selectInspector('recipe'); };
$('btnDel').onclick=async()=>{ if(!curRecipe||!confirm('删除当前方案？历史检测记录会保留。'))return; try{await api('/api/recipes/'+curRecipe,{method:'DELETE'});curRecipe=null;await loadRecipes();setRecipeState('');toast('方案已删除','ok');}catch(e){msg('recipeMsg',e.message);toast('删除失败：'+e.message,'error');} };
$('btnExportRecipes').onclick=()=>location.href='/api/recipes/export';
$('btnImportRecipes')?.addEventListener('click',()=>$('importFile').click());
if($('importFile'))$('importFile').onchange=async ev=>{ const f=ev.target.files[0]; if(!f)return; try{const list=JSON.parse(await f.text());const r=await post('/api/recipes/import',{recipes:Array.isArray(list)?list:list.recipes});msg('recipeMsg',`导入完成：新增 ${r.added}，更新 ${r.updated}`,true);await loadRecipes();}catch(e){msg('recipeMsg',e.message);} ev.target.value=''; };

/* ---------------- 左侧节点画布（拖拽/连线/分支） ---------------- */
function nodePosition(op,index){
  if(op.position&&Number.isFinite(Number(op.position.x))&&Number.isFinite(Number(op.position.y)))return op.position;
  const start=18+Math.max(1,cameraSources.length)*76+12;
  return {x:18,y:start+index*76};
}
function renderFlowTree(){
  const ol=$('opChain'); if(!ol)return; ol.replaceChildren();
  opChain.forEach((op,index)=>{
    const pos=nodePosition(op,index);op.position=pos;
    const li=document.createElement('li');
    li.className='flow-node canvas-node'+(op.type==='branch'?' branch-node':'')+(op.disabled?' is-off':'')+(selected.type==='operator'&&selected.uid===op._uid?' selected':'');
    li.dataset.uid=op._uid; li.style.left=pos.x+'px';li.style.top=pos.y+'px';
    li.innerHTML=`<span class="node-port in"></span><span class="node-index">${op.type==='branch'?'分':index+2}</span><div class="flow-node-text"><b></b><small></small></div><span class="node-state"></span><span class="node-port out"></span><button class="node-more" title="编辑节点属性" aria-label="编辑节点属性">⋯</button>`;
    li.querySelector('b').textContent=opName(op);
    li.querySelector('small').textContent=op.type==='branch'?`${op.condition?.equals==='false'?'未通过':'通过'}时执行`:(op.disabled?'已停用':(op.roi?.width?`区域 ${Math.round(op.roi.width)}×${Math.round(op.roi.height)}`:'全图'));
    li.querySelector('.node-state').textContent=op.disabled?'停':'';
    li.onpointerdown=ev=>{
      if(ev.button!==0)return;ev.stopPropagation();selectInspector('operator',op._uid);
      const canvas=$('flowCanvas').getBoundingClientRect();
      nodeDrag={op,startX:ev.clientX,startY:ev.clientY,origX:pos.x,origY:pos.y,canvas};
      try{li.setPointerCapture?.(ev.pointerId);}catch{/* 合成事件或指针已释放时忽略 */}
    };
    li.onclick=ev=>ev.stopPropagation();
    ol.append(li);
  });
  const summary=$('opSummary');
  if(summary)summary.textContent=opChain.length?`${opChain.length} 个节点 · 执行顺序按连线序号`:'未添加算子时使用默认检测链';
  const count=$('flowCount');
  if(count)count.textContent=`${opChain.length} 步 · ${cameraSources.length} 相机`;
  ensureUids();drawFlowWires();setTimeout(drawFlowWires,30);
}
function drawFlowWires(){
  const svg=$('flowWires'),canvas=$('flowCanvas');if(!svg||!canvas)return;
  const w=Math.max(canvas.clientWidth,canvas.scrollWidth),h=Math.max(canvas.clientHeight,canvas.scrollHeight);
  svg.setAttribute('width',w);svg.setAttribute('height',h);svg.setAttribute('viewBox',`0 0 ${w} ${h}`);svg.replaceChildren();
  const nodes=[...cameraSources.map(c=>({uid:'cam:'+c.id,x:c.position?.x??16,y:c.position?.y??18,w:184,h:48})),...opChain.map(o=>({uid:o._uid,x:o.position?.x??18,y:o.position?.y??104,w:184,h:48}))];
  let previous=null;
  nodes.forEach(n=>{
    const el=n.uid.startsWith('cam:')?document.querySelector(`[data-cam-uid="${CSS.escape(n.uid.slice(4))}"]`):document.querySelector(`[data-uid="${CSS.escape(n.uid)}"]`);
    if(el){n.w=el.offsetWidth||184;n.h=el.offsetHeight||48;}
    if(previous){
      const p=previous;const x1=p.x+p.w/2,y1=p.y+p.h,x2=n.x+n.w/2,y2=n.y,dy=Math.max(24,(y2-y1)*.45);
      const path=document.createElementNS('http://www.w3.org/2000/svg','path');
      path.setAttribute('d',`M${x1},${y1} C${x1},${y1+dy} ${x2},${y2-dy} ${x2},${y2}`);path.setAttribute('class','flow-wire');svg.append(path);
    }
    previous=n;
  });
  const maxBottom=nodes.reduce((m,n)=>Math.max(m,n.y+n.h+24),0);
  if(maxBottom>canvas.scrollHeight){const layer=$('opChain');if(layer)layer.style.minHeight=maxBottom+'px';}
}
function syncChainOrderToLayout(){
  if(opChain.length<2)return false;
  const ranked=opChain.map((op,index)=>{
    const p=op.position&&Number.isFinite(Number(op.position.y))?op.position:nodePosition(op,index);
    return {op,index,y:Number(p.y)||0,x:Number(p.x)||0};
  }).sort((a,b)=>a.y-b.y||a.x-b.x||a.index-b.index).map(item=>item.op);
  const changed=ranked.some((op,i)=>op!==opChain[i]);
  if(changed)opChain=ranked;
  return changed;
}
function dropIndexForY(y,excludeUid=null){
  const items=opChain.map((op,index)=>{
    if(excludeUid&&op._uid===excludeUid)return null;
    const p=op.position&&Number.isFinite(Number(op.position.y))?op.position:nodePosition(op,index);
    return {index,y:Number(p.y)+24};
  }).filter(Boolean).sort((a,b)=>a.y-b.y);
  for(const item of items){ if(y<item.y)return item.index; }
  return opChain.length;
}
function showFlowDrop(y,{excludeUid=null,mode='add'}={}){
  const canvas=$('flowCanvas'),line=$('flowDropLine'),hint=$('flowDropHint');
  if(!canvas||!line||!hint)return;
  const index=dropIndexForY(y,excludeUid);
  let top;
  if(index<opChain.length){
    const op=opChain[index],p=op.position||nodePosition(op,index);
    top=Number(p.y)-6;
  }else if(opChain.length){
    const last=opChain[opChain.length-1],p=last.position||nodePosition(last,opChain.length-1);
    top=Number(p.y)+56;
  }else top=Math.max(10,y);
  line.hidden=false;line.style.top=Math.max(4,top)+'px';
  hint.hidden=false;
  hint.textContent=mode==='move'?`调整到第 ${index+1} 步`:(index>=opChain.length?'添加到流程末尾':`插入为第 ${index+1} 步`);
  canvas.classList.add('drop-active');
}
function hideFlowDrop(){
  const canvas=$('flowCanvas'),line=$('flowDropLine'),hint=$('flowDropHint');
  if(line)line.hidden=true;
  if(hint)hint.hidden=true;
  if(canvas)canvas.classList.remove('drop-active');
}
function addOperatorAt(id,index,dropY){
  if(!id)return;
  const op={id};
  if(['measureCircle','measureRect','shapeDefect'].includes(id))op.targetUnit='px';
  const insertAt=Math.max(0,Math.min(Number(index)||0,opChain.length));
  const minY=18+Math.max(1,cameraSources.length)*76+8;
  const y=Math.max(minY,Number(dropY)||minY);
  for(let i=insertAt;i<opChain.length;i++){
    const cur=opChain[i],p=cur.position||nodePosition(cur,i);
    cur.position={...p,y:Number(p.y)+76};
  }
  op.position={x:18,y};
  opChain.splice(insertAt,0,op);ensureUids();
  renderFlowTree();selectInspector('operator',op._uid);schedulePreview(true);persistRecipeQuietly();
  requestAnimationFrame(()=>document.querySelector(`[data-uid="${CSS.escape(op._uid)}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'}));
}
const flowCanvasEl=$('flowCanvas');
if(flowCanvasEl){
  flowCanvasEl.addEventListener('dragover',ev=>{
    if(!dragOpId)return;
    ev.preventDefault();
    if(ev.dataTransfer)ev.dataTransfer.dropEffect='copy';
    const rect=flowCanvasEl.getBoundingClientRect();
    showFlowDrop(ev.clientY-rect.top+flowCanvasEl.scrollTop);
  });
  flowCanvasEl.addEventListener('dragleave',ev=>{ if(!flowCanvasEl.contains(ev.relatedTarget))hideFlowDrop(); });
  flowCanvasEl.addEventListener('drop',ev=>{
    if(!dragOpId)return;
    ev.preventDefault();
    const id=dragOpId;dragOpId=null;
    const rect=flowCanvasEl.getBoundingClientRect();
    const y=ev.clientY-rect.top+flowCanvasEl.scrollTop;
    const index=dropIndexForY(y);
    hideFlowDrop();
    addOperatorAt(id,index,y);
  });
}
document.addEventListener('pointermove',ev=>{
  if(!nodeDrag)return;const dx=ev.clientX-nodeDrag.startX,dy=ev.clientY-nodeDrag.startY;
  const pos={x:Math.max(4,nodeDrag.origX+dx),y:Math.max(4,nodeDrag.origY+dy)};
  let el;
  if(nodeDrag.op){nodeDrag.op.position=pos;el=document.querySelector(`[data-uid="${CSS.escape(nodeDrag.op._uid)}"]`);}
  else if(nodeDrag.camera){nodeDrag.camera.position=pos;el=document.querySelector(`[data-cam-uid="${CSS.escape(nodeDrag.camera.id)}"]`);}
  if(el){el.style.left=pos.x+'px';el.style.top=pos.y+'px';}
  if(nodeDrag.op&&flowCanvasEl){
    const rect=flowCanvasEl.getBoundingClientRect();
    showFlowDrop(ev.clientY-rect.top+flowCanvasEl.scrollTop,{excludeUid:nodeDrag.op._uid,mode:'move'});
  }
  drawFlowWires();
});
document.addEventListener('pointerup',()=>{
  if(nodeDrag){
    const moved=nodeDrag.op;
    nodeDrag=null;hideFlowDrop();
    if(moved){syncChainOrderToLayout();renderFlowTree();}
    drawFlowWires();persistRecipeQuietly();
  }
});
function autoLayout(){
  const base=18+cameraSources.length*76+8;
  cameraSources.forEach((c,i)=>{c.position={x:18,y:18+i*76};});
  opChain.forEach((op,i)=>{op.position={x:18,y:base+i*76};});
  renderFlowTree();renderCameraList(true);persistRecipeQuietly();
}
$('btnAutoLayout').onclick=autoLayout;
let saveTimer=null;
async function persistRecipeQuietly(){
  clearTimeout(saveTimer);
  saveTimer=setTimeout(async()=>{
    try{
      if(curRecipe){const r=await post('/api/recipes',recipePayload());const i=recipes.findIndex(x=>x.id===r.id);if(i>=0)recipes[i]=r;}
      await post('/api/camera-sources/layout',{positions:Object.fromEntries(cameraSources.map(c=>[c.id,c.position]))});
      msg('recipeMsg','流程布局已自动保存',true);setRecipeState('已自动保存','ok');
    }catch(e){msg('recipeMsg','流程自动保存失败：'+e.message);toast('流程自动保存失败：'+e.message,'error');}
  },250);
}
function insertNodes(nodes){
  const sel=selected.type==='operator'?selectedOp():null;
  let index=opChain.length;
  if(sel){const i=opChain.indexOf(sel);index=i+(sel.type==='endBranch'?0:1);}
  const basePos=sel?.position||{x:18,y:opChain.reduce((m,o)=>Math.max(m,(o.position?.y||0)+76),18+cameraSources.length*76+8)};
  for(let i=index;i<opChain.length;i++){const p=opChain[i].position||{x:18,y:104+i*76};opChain[i].position={...p,y:p.y+76*nodes.length};}
  nodes.forEach((op,k)=>{op.position={x:basePos.x,y:basePos.y+76*(k+1)};});
  opChain.splice(index,0,...nodes);ensureUids();
  return nodes[0];
}
function addOperator(id){
  if(!id)return;
  const op={id};
  if(['measureCircle','measureRect','shapeDefect'].includes(id))op.targetUnit='px';
  if(id==='dlClassify'){
    op.threshold=0.6;op.output='okng';op.okCategories='';
    const first=classifierModels.find(m=>m.activeVersion!=null);
    if(first)op.model='registry:'+first.id;
  }
  const added=insertNodes([op]);
  renderFlowTree();selectInspector('operator',added._uid);schedulePreview(true);persistRecipeQuietly();
  requestAnimationFrame(()=>document.querySelector(`[data-uid="${CSS.escape(added._uid)}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'}));
}
function renderOperatorLibrary(){
  const box=$('opCatalog');if(!box)return;box.replaceChildren();
  const groups={};opCatalog.filter(o=>!opSearchText||`${o.name} ${o.id} ${o.category}`.toLowerCase().includes(opSearchText.toLowerCase())).forEach(o=>(groups[o.category]=groups[o.category]||[]).push(o));
  Object.entries(groups).forEach(([cat,list])=>{
    const details=document.createElement('details');details.className='op-category';details.open=!collapsedCategories.has(cat)||opSearchText;
    const summary=document.createElement('summary');summary.textContent=`${cat} (${list.length})`;summary.onclick=()=>{if(collapsedCategories.has(cat))collapsedCategories.delete(cat);else collapsedCategories.add(cat);};
    const grid=document.createElement('div');grid.className='op-library-grid';
    list.forEach(o=>{
      const b=document.createElement('button');
      b.className='op-library-item';b.textContent=o.name;b.title=`点击添加${o.name}，或拖到左侧流程指定位置`;
      b.draggable=true;b.dataset.opId=o.id;
      b.onclick=()=>addOperator(o.id);
      b.addEventListener('dragstart',ev=>{
        dragOpId=o.id;
        try{ev.dataTransfer.effectAllowed='copy';ev.dataTransfer.setData('text/plain','vf-op:'+o.id);}catch{}
        b.classList.add('dragging');
      });
      b.addEventListener('dragend',()=>{ dragOpId=null;b.classList.remove('dragging');hideFlowDrop(); });
      grid.append(b);
    });
    details.append(summary,grid);box.append(details);
  });
  if(!Object.keys(groups).length){
    const empty=document.createElement('div');empty.className='empty-state compact';
    empty.innerHTML='<b>没有匹配的算子</b><span>换一个关键词，或清空搜索查看全部算子。</span>';
    box.append(empty);
  }
}
$('opSearch').oninput=e=>{opSearchText=e.target.value;renderOperatorLibrary();};
if($('btnOpDefault'))$('btnOpDefault').onclick=()=>{opChain=[{id:'gaussian',ksize:5},{id:'threshold',value:115,inverse:true},{id:'open',ksize:3,iterations:1}];ensureUids();renderFlowTree();selectInspector('recipe');schedulePreview();};
if($('btnOpClear'))$('btnOpClear').onclick=()=>{if(confirm('清空当前方案的算子流程？')){opChain=[];renderFlowTree();selectInspector('recipe');}};
$('btnAddBranch').onclick=()=>{
  const branch={id:'branch',type:'branch',name:'条件分支',condition:{field:'lastPassed',equals:'true'}};
  const end={id:'endBranch',type:'endBranch',name:'结束分支'};
  const added=insertNodes([branch,end]);
  ensureUids();renderFlowTree();selectInspector('operator',added._uid);persistRecipeQuietly();
};

/* ---------------- 右侧算子属性 ---------------- */
function renderOperatorInspector(){
  const op=selectedOp(), box=$('opInspector'); if(!op){box.innerHTML='<div class="empty-state"><span class="empty-icon">◇</span><b>未选择流程步骤</b><span>点击左侧流程节点，或从算子库拖拽算子到流程区后编辑参数。</span></div>';return;}
  const isBranch=op.type==='branch'||op.type==='endBranch';
  const meta=opCatalog.find(m=>m.id===op.id)||{params:[]};
  box.replaceChildren();
  const sec=document.createElement('div');sec.className='param-section';
  sec.innerHTML=`<div class="param-section-title">${esc(opName(op))}</div>
    <div class="param-grid" id="opParamGrid"></div>
    ${op.type==='endBranch'?'<div class="hint">结束分支与最近的条件分支配对；条件不满足时，两者之间的算子整体跳过。</div>':`<div class="row"><button id="opPreview" class="small primary">查看此步骤</button><button id="opToggle" class="ghost small">${op.disabled?'启用节点':'停用节点'}</button><button id="opDelete" class="danger small">删除</button></div>
    <div class="row"><button id="opUp" class="ghost small">上移</button><button id="opDown" class="ghost small">下移</button><button id="opDuplicate" class="ghost small">复制</button></div>`}`;
  box.append(sec);
  const grid=$('opParamGrid');
  (meta.params||[]).forEach(key=>{
    const spec=opParams[key]||{label:key,type:'text'};
    const label=document.createElement('label');label.textContent=key==='model'&&op.id==='dlClassify'?'分类模型':(spec.label||key);
    let input;
    if(spec.type==='checkbox'){input=document.createElement('input');input.type='checkbox';input.checked=op[key]===true||op[key]==='true';}
    else if(key==='model'&&op.id==='dlClassify'){
      input=document.createElement('select');
      input.append(new Option(classifierModels.length?'（选择分类模型）':'暂无分类模型，请先训练',''));
      classifierModels.forEach(m=>{
        const acc=m.active?.metrics?.accuracy;
        input.append(new Option(`${m.name} · v${m.activeVersion??'-'}${acc!=null?` · ${Math.round(acc*1000)/10}%`:''}`,`registry:${m.id}`));
      });
      if(op[key]&&![...input.options].some(o=>o.value===op[key]))input.append(new Option(op[key],op[key]));
      input.value=op[key]||'';
    }
    else if(key==='output'&&op.id==='dlClassify'){
      input=document.createElement('select');
      [['okng','OK / NG'],['category','仅输出类别']].forEach(([v,t])=>input.append(new Option(t,v)));
      input.value=op[key]||'okng';
    }
    else if(key==='templateFile'){
      input=document.createElement('select');
      input.append(new Option('（未选择模板）',''));
      templateList.forEach(t=>input.append(new Option(`${t.name}（${Math.round(t.size/1024)} KB）`,t.name)));
      if(op[key]&&!templateList.some(t=>t.name===op[key]))input.append(new Option(op[key],op[key]));
      input.value=op[key]||'';
    }
    else if(spec.type==='select'||['mode','method'].includes(key)){
      input=document.createElement('select');
      const options=key==='mode'?[['external','最外层轮廓'],['list','全部轮廓'],['tree','轮廓树']]:key==='method'?[['simple','简单逼近'],['none','完整点集']]:[];
      options.forEach(([v,t])=>input.append(new Option(t,v)));input.value=op[key]??options[0]?.[0];
    }else{input=document.createElement('input');input.type=spec.type||'text';if(spec.step)input.step=spec.step;if(spec.min!=null)input.min=spec.min;if(spec.max!=null)input.max=spec.max;input.value=op[key]??'';if(spec.placeholder)input.placeholder=spec.placeholder;}
    input.oninput=()=>{op[key]=input.type==='checkbox'?input.checked:input.value;renderFlowTree();schedulePreview();};
    label.append(input);grid.append(label);
  });
  if(op.id==='dlClassify'){
    const hint=document.createElement('div');hint.className='hint';
    hint.textContent=classifierModels.length
      ? '模型取“已发布版本”；输出 OK/NG 时，类别名称为 OK（或填写在 OK 类别中）视为通过，其余类别判为 NG。'
      : '还没有分类模型：请先打开“工具 → 数据集与分类训练”完成标注与训练。';
    sec.append(hint);
    if(!classifierModels.length){
      const open=document.createElement('button');open.className='ghost small';open.textContent='打开数据集与训练';
      open.onclick=()=>{openDatasetModal('train');};
      sec.append(open);
    }
  }
  if(op.type==='branch'){
    const b=document.createElement('div');b.className='param-section';
    b.innerHTML=`<div class="param-section-title">分支条件</div><label>变量<select id="branchField"><option value="lastPassed">上一测量结果</option></select></label>
      <label>等于<select id="branchValue"><option value="true">通过</option><option value="false">未通过</option></select></label>
      <div class="hint">选中此分支后，从右侧算子库添加的节点会插入到“条件分支”和“结束分支”之间；条件不满足时整段跳过。</div>`;
    box.append(b);
    $('branchValue').value=String(op.condition?.equals??'true');
    $('branchValue').onchange=e=>{op.condition={field:'lastPassed',equals:e.target.value};renderFlowTree();persistRecipeQuietly();};
  }
  if(isBranch){
    const nav=document.createElement('div');nav.className='param-section';
    nav.innerHTML='<div class="row"><button id="opUp" class="ghost small">上移</button><button id="opDown" class="ghost small">下移</button><button id="opDelete" class="danger small">删除</button></div>';
    box.append(nav);
    $('opDelete').onclick=()=>deleteSelected();
    $('opUp').onclick=()=>moveBy(-1);$('opDown').onclick=()=>moveBy(1);
  }
  if(isBranch)return;
  const roi=document.createElement('div');roi.className='param-section';
  roi.innerHTML=`<div class="param-section-title">节点检测区域</div><div class="param-grid">
    <label>X<input id="opRoiX" type="number" min="0"></label><label>Y<input id="opRoiY" type="number" min="0"></label>
    <label>宽<input id="opRoiW" type="number" min="0"></label><label>高<input id="opRoiH" type="number" min="0"></label></div>
    <div class="row"><button id="opDrawRoi" class="ghost small">在画面框选区域</button><button id="opClearRoi" class="ghost small">清除区域</button></div>
    <div class="hint">仅对轮廓/测量类节点生效；坐标基于原图。</div>`;
  box.append(roi);
  const r=op.roi||{};$('opRoiX').value=r.x||0;$('opRoiY').value=r.y||0;$('opRoiW').value=r.width||0;$('opRoiH').value=r.height||0;
  ['X','Y','W','H'].forEach((p,i)=>{ $('opRoi'+p).oninput=e=>{ const nr={...(op.roi||{}),[['x','y','width','height'][i]]:Number(e.target.value)||0};op.roi=nr;renderFlowTree();schedulePreview(); }; });
  $('opDrawRoi').onclick=()=>startRoiDraw(op);
  $('opClearRoi').onclick=()=>{delete op.roi;renderOperatorInspector();renderFlowTree();schedulePreview();};
  $('opPreview').onclick=()=>schedulePreview(true);
  $('opToggle').onclick=()=>{op.disabled=!op.disabled;renderFlowTree();renderOperatorInspector();persistRecipeQuietly();};
  $('opDelete').onclick=deleteSelected;
  $('opDuplicate').onclick=()=>{const i=opChain.findIndex(o=>o._uid===op._uid);const copy=JSON.parse(JSON.stringify(op));copy._uid=null;copy.position={...op.position,y:op.position.y+76};ensureUids();opChain.splice(i+1,0,copy);ensureUids();renderFlowTree();selectInspector('operator',copy._uid);persistRecipeQuietly();};
  $('opUp').onclick=()=>moveBy(-1);$('opDown').onclick=()=>moveBy(1);
  function deleteSelected(){opChain=opChain.filter(o=>o._uid!==op._uid);renderFlowTree();selectInspector('recipe');schedulePreview();persistRecipeQuietly();}
  function moveBy(delta){const i=opChain.findIndex(o=>o._uid===op._uid);const j=i+delta;if(j<0||j>=opChain.length)return;const a=opChain[i],b=opChain[j];[opChain[i],opChain[j]]=[b,a];const pa=a.position?{...a.position}:null,pb=b.position?{...b.position}:null;if(pa&&pb){a.position=pb;b.position=pa;}renderFlowTree();schedulePreview();persistRecipeQuietly();}
}

/* ---------------- 相机列表与属性 ---------------- */
function renderCameraList(force=false){
  const box=$('cameraList'); if(!box)return;
  const signature=JSON.stringify([selectedCameraId,cameraSources.map(c=>[c.id,c.name,c.deviceId,c.connected,c.status,c.lastError])]);
  if(!force&&signature===lastCameraSignature&&box.children.length===cameraSources.length)return;
  lastCameraSignature=signature;
  box.replaceChildren();
  cameraSources.forEach((c,index)=>{
    if(!c.position||!Number.isFinite(Number(c.position.x))||!Number.isFinite(Number(c.position.y)))c.position={x:18,y:18+index*76};
    const row=document.createElement('div');row.className='camera-item camera-node'+(String(c.id)===String(selectedCameraId)?' selected':'');
    row.dataset.camUid=c.id;
    row.innerHTML=`<span class="node-port in"></span><span class="node-port out"></span><span class="camera-dot ${c.connected?'on':c.status==='error'?'error':''}"></span><div><b></b><small></small></div>`;
    row.querySelector('b').textContent=c.name||('相机 '+c.id);
    row.querySelector('small').textContent=`${c.connected?'● ':''}${c.statusText||(c.connected?'已连接':'未连接')} · 设备 ${c.deviceId}`;
    row.title=c.lastError||'';
    row.style.left=c.position.x+'px';row.style.top=c.position.y+'px';
    row.onpointerdown=ev=>{
      if(ev.button!==0)return;ev.stopPropagation();selectedCameraId=c.id;renderCameraList();selectInspector('camera');
      const pos=c.position||(c.position={x:parseFloat(row.style.left)||16,y:parseFloat(row.style.top)||18});
      nodeDrag={camera:c,startX:ev.clientX,startY:ev.clientY,origX:pos.x,origY:pos.y};
      try{row.setPointerCapture?.(ev.pointerId);}catch{/* 合成事件或指针已释放时忽略 */}
    };
    row.onclick=ev=>ev.stopPropagation();
    box.append(row);
  });
  if(!cameraSources.length)box.innerHTML='<div class="hint" style="padding:8px">尚未添加相机</div>';
  const sel=$('camSel');
  if(sel&&selectedCameraId!=null){
    const c=cameraSources.find(x=>String(x.id)===String(selectedCameraId));
    if(c?.deviceId!=null){
      const id=String(c.deviceId);
      if(![...sel.options].some(o=>o.value===id))sel.append(new Option(`设备 ${id}${c.connected?'（已连接）':''}`,id));
      sel.value=id;
    }
  }
  drawFlowWires();
}
function renderCameraInspector(){
  const c=cameraSources.find(x=>String(x.id)===String(selectedCameraId));
  if(c){
    $('cameraPropertySummary').textContent=`${c.name}（配置 ${c.id} / 设备 ${c.deviceId}）：${c.statusText||'未连接'}${c.lastError?'；'+c.lastError:''}`;
    if(document.activeElement!==$('camWidth'))$('camWidth').placeholder=c.width||'宽';
    if(document.activeElement!==$('camHeight'))$('camHeight').placeholder=c.height||'高';
    if(document.activeElement!==$('camFocus'))$('camFocus').value=focusState.supported===true&&focusState.value!=null?focusState.value:(c.focus??'');
    if(document.activeElement!==$('camAutofocus'))$('camAutofocus').checked=c.autofocus===true;
    if(document.activeElement!==$('camBackend'))$('camBackend').value=c.backend||'DSHOW';
  }
  const del=$('btnDeleteCamera'); if(del)del.disabled=!c;
}
$('btnAddCamera').onclick=()=>{const box=$('addCameraForm');box.hidden=!box.hidden;if(!box.hidden)$('newCamName').focus();};
$('btnCancelCamera').onclick=()=>{$('addCameraForm').hidden=true;};
$('btnSaveCamera').onclick=async()=>{
  try{const id=$('newCamId').value.trim();if(!id)throw new Error('请填写设备编号');const r=await post('/api/camera-sources',{deviceId:id,name:$('newCamName').value||('相机 '+id)});$('newCamId').value='';$('newCamName').value='';$('addCameraForm').hidden=true;selectedCameraId=r.camera?.id||null;await refreshCameras();selectInspector('camera');await persistRecipeQuietly();}catch(e){msg('camMsg',e.message);}
};
$('btnDeleteCamera').onclick=async()=>{if(!selectedCameraId||!confirm('删除选中的相机配置？'))return;try{await api('/api/camera-sources/'+encodeURIComponent(selectedCameraId),{method:'DELETE'});selectedCameraId=null;await refreshCameras();}catch(e){msg('camMsg',e.message);}};
async function refreshCameras(){
  try{
    const d=await api('/api/camera-sources');cameraSources=d.cameras||[];
    if(!selectedCameraId&&cameraSources[0])selectedCameraId=cameraSources[0].id;
    renderCameraList();renderCameraInspector();updateHeaderStatus();syncFocusWithCamera();
  }catch{}
}
$('btnScan').onclick=async()=>{
  msg('camMsg','正在扫描可取图相机…',true);
  try{
    const d=await api('/api/cameras');const devices=d.devices||[],unavailable=d.unavailable||[];
    const sel=$('camSel');sel.replaceChildren();devices.forEach(x=>sel.append(new Option(`相机 ${x.id} · ${x.backend||''} ${x.width}×${x.height}`,x.id)));
    unavailable.forEach(x=>{const o=new Option(`相机 ${x.id}（不可读）`,x.id);o.disabled=true;o.title=x.reason||'';sel.append(o);});
    if(selectedCameraId!=null&&[...sel.options].some(o=>o.value===String(selectedCameraId)))sel.value=String(selectedCameraId);
    if(devices.length)msg('camMsg',`发现 ${devices.length} 台可取图相机${unavailable.length?`，${unavailable.length} 台不可读`:''}`,true);
    else msg('camMsg',unavailable.length?'设备可打开但无法读取画面，请检查占用、隐私权限或驱动':'未发现相机，可上传图片复检');
  }catch(e){msg('camMsg',e.message);}
};
$('btnConnect').onclick=async()=>{
  try{
    const source=cameraSources.find(c=>String(c.id)===String(selectedCameraId));
    const id=$('camSel').value||source?.deviceId||'0';
    const r=await post('/api/camera/connect',{sourceId:source?.id,id,backend:$('camBackend').value,width:$('camWidth').value,height:$('camHeight').value,focus:$('camFocus').value,autofocus:$('camAutofocus').checked});
    if(source)selectedCameraId=source.id;lastSyncedCameraId=source?.id||String(id);currentFrame=r.frame;currentFrameId=r.frame.id;currentFrameSession=r.frame.session;
    showImageFrame(r.frame);startMjpeg();await refreshCameras();msg('camMsg',`相机 #${id} 已连接，实时画面已开启`,true);
  }catch(e){msg('camMsg',e.message);await refreshCameras();}
};
$('btnDisconnect').onclick=async()=>{try{await post('/api/camera/disconnect');stopMjpeg();await refreshCameras();msg('camMsg','相机已断开',true);}catch(e){msg('camMsg',e.message);}};
$('btnApplyCamera').onclick=async()=>{
  try{
    const r=await post('/api/camera/settings',{sourceId:selectedCameraId,width:$('camWidth').value,height:$('camHeight').value,focus:$('camFocus').value,autofocus:$('camAutofocus').checked,exposure:$('camExposure').value,gain:$('camGain').value});
    const actual=r.settings?.actual||{},requested=r.settings?.requested||{};
    const mismatch=Object.keys(requested).filter(k=>typeof actual[k]!=='number'||Math.abs(actual[k]-requested[k])>Math.max(.5,requested[k]*.05));
    msg('camParamMsg',`回读：${Object.entries(actual).map(([k,v])=>`${k}=${v}`).join(' · ')||'无'}${mismatch.length?`；未生效：${mismatch.join(',')}（可能不支持或处于自动模式）`:'；请求项已回读一致'}`,!mismatch.length);
    showImageFrame(r);await refreshCameras();
  }catch(e){msg('camMsg',e.message);toast('相机参数下发失败：'+e.message,'error');}
};

/* ---------------- 镜头调焦（GET/POST /api/camera/focus） ---------------- */
const focusState={supported:null,reason:'',min:0,max:255,step:1,value:null,autofocus:false,busy:false,cameraKey:''};
function focusInputs(){ return ['focusSlider','btnFocusRead','btnFocusApply','btnFocusNear','btnFocusFar','btnFocusAuto'].map($).filter(Boolean); }
function setFocusTag(text,tone=''){
  const el=$('focusSupportTag'); if(!el)return;
  el.textContent=text; el.className='tag-pill'+((tone==='ok'||tone==='warn'||tone==='ng')?' '+tone:'');
}
function renderFocusState(){
  const connected=cameraSources.some(c=>c.connected);
  const enabled=connected&&focusState.supported===true&&!focusState.busy;
  focusInputs().forEach(el=>{ el.disabled=!enabled; });
  const slider=$('focusSlider');
  if(slider){ slider.min=focusState.min; slider.max=focusState.max; slider.step=focusState.step; if(focusState.value!=null)slider.value=focusState.value; }
  const focusInput=$('camFocus'); if(focusInput)focusInput.disabled=!enabled;
  $('focusReadout').textContent=focusState.value==null?'-':String(focusState.value);
  const hud=$('focusHud');
  if(hud){ hud.hidden=!(enabled&&focusState.value!=null); hud.textContent=focusState.value==null?'':'对焦 '+focusState.value; }
  if(focusState.busy)setFocusTag('通信中…','warn');
  else if(focusState.supported===true)setFocusTag('可用','ok');
  else if(focusState.supported===false)setFocusTag('不可用','ng');
  else setFocusTag(connected?'待读取':'待连接','');
}
function setFocusUnsupported(reason){
  focusState.supported=false; focusState.reason=reason||'当前相机不支持软件调焦';
  msg('focusMsg',focusState.reason,false);
  renderFocusState();
}
function syncFocusWithCamera(){
  const connected=cameraSources.find(c=>c.connected);
  const key=connected?String(connected.deviceId||connected.id):'';
  if(key&&key!==focusState.cameraKey){
    focusState.cameraKey=key; readFocus({silent:true});
  }else if(!key&&focusState.cameraKey){
    focusState.cameraKey='';focusState.supported=null;focusState.value=null;
    setFocusUnsupported('相机未连接或已断开，调焦控件已禁用。');
  }else renderFocusState();
}
function applyFocusInfo(data,{notify=false}={}){
  if(!data||data.supported===false){ setFocusUnsupported(data?.reason||data?.message||'当前相机或驱动不支持软件调焦'); return; }
  focusState.supported=true; focusState.reason='';
  const min=Number(data.min??data.minFocus),max=Number(data.max??data.maxFocus),step=Number(data.step??data.focusStep);
  if(Number.isFinite(min))focusState.min=min;
  if(Number.isFinite(max))focusState.max=max;
  if(Number.isFinite(step)&&step>0)focusState.step=step;
  const value=Number(data.actual??data.focus??data.value??data.current??data.currentFocus);
  if(Number.isFinite(value)){
    focusState.value=+value.toFixed(3);
    const input=$('camFocus');
    if(input&&document.activeElement!==input)input.value=focusState.value;
    const slider=$('focusSlider'); if(slider)slider.value=focusState.value;
  }
  if(typeof data.autofocus==='boolean'){ focusState.autofocus=data.autofocus; $('camAutofocus').checked=data.autofocus; }
  msg('focusMsg',data.message||(focusState.value==null?'调焦接口可用，可读取或下发对焦值':'当前对焦值 '+focusState.value),true);
  renderFocusState();
  if(notify)toast(focusState.value==null?'调焦接口已就绪':'对焦值已更新：'+focusState.value,'ok');
}
function focusErrorText(e){
  if(e.status===404||e.status===501||e.code==='API_NOT_FOUND')return '当前后端未提供调焦接口（GET/POST /api/camera/focus），调焦控件已禁用。';
  if(e.status===409||e.code==='CAMERA_NOT_CONNECTED')return '请先连接相机，再读取或调整对焦。';
  if(e.status===401)return '登录已失效，请重新登录。';
  return e.message||'调焦接口不可用，调焦控件已禁用。';
}
async function readFocus({silent=false}={}){
  if(!cameraSources.some(c=>c.connected)){
    focusState.supported=null; focusState.value=null;
    msg('focusMsg','请先连接相机；连接后会自动读取镜头对焦支持情况。',"info");
    renderFocusState(); return;
  }
  focusState.busy=true; setFocusTag('读取中…','warn'); renderFocusState();
  try{
    applyFocusInfo(await api('/api/camera/focus'),{notify:!silent});
  }catch(e){
    setFocusUnsupported(focusErrorText(e));
    if(!silent)toast(focusErrorText(e),'error');
  }finally{ focusState.busy=false; renderFocusState(); }
}
async function applyFocusValue(value,{notify=true}={}){
  if(focusState.supported!==true){ msg('focusMsg',focusState.reason||'当前相机不支持软件调焦'); return; }
  const n=Number(value);
  if(!Number.isFinite(n)){ msg('focusMsg','请输入有效的对焦值'); toast('请输入有效的对焦值','error'); return; }
  focusState.busy=true; setFocusTag('下发中…','warn'); renderFocusState();
  try{
    const data=await post('/api/camera/focus',{focus:n,sourceId:selectedCameraId});
    applyFocusInfo(data);
    if(focusState.supported!==true){ toast(focusState.reason||'相机未接受调焦请求','error'); return; }
    if(notify)toast('对焦值已下发：'+(focusState.value??n),'ok');
  }catch(e){
    if(e.status===404||e.status===501||e.status===409||e.code==='API_NOT_FOUND'||e.code==='CAMERA_NOT_CONNECTED'){
      setFocusUnsupported(focusErrorText(e));
    }else{
      msg('focusMsg','调焦失败：'+e.message);
    }
    toast('调焦失败：'+e.message,'error');
  }finally{ focusState.busy=false; renderFocusState(); }
}
async function enableAutofocus(){
  if(focusState.supported!==true)return msg('focusMsg',focusState.reason||'当前相机不支持软件调焦');
  focusState.busy=true; setFocusTag('自动对焦中…','warn'); renderFocusState();
  try{
    const data=await post('/api/camera/focus',{autofocus:true,sourceId:selectedCameraId});
    applyFocusInfo(data);
    const ok=data.autofocus!==false&&data.supported!==false;
    if(ok){ $('camAutofocus').checked=true; toast('已请求自动对焦，请观察画面清晰度','ok'); }
    else toast('相机未接受自动对焦请求','error');
  }catch(e){
    setFocusUnsupported(focusErrorText(e)); toast(focusErrorText(e),'error');
  }finally{ focusState.busy=false; renderFocusState(); }
}
$('focusSlider')?.addEventListener('input',e=>{
  const v=Number(e.target.value);
  if(!Number.isFinite(v))return;
  focusState.value=v; $('camFocus').value=v; $('focusReadout').textContent=v;
  const hud=$('focusHud'); if(hud){ hud.hidden=false; hud.textContent='对焦 '+v; }
});
$('focusSlider')?.addEventListener('change',e=>applyFocusValue(e.target.value));
$('btnFocusRead').onclick=()=>readFocus();
$('btnFocusApply').onclick=()=>applyFocusValue($('camFocus').value);
$('camFocus').addEventListener('keydown',e=>{ if(e.key==='Enter')applyFocusValue($('camFocus').value); });
function nudgeFocus(delta){
  const current=Number(focusState.value??$('camFocus').value);
  if(!Number.isFinite(current)){ msg('focusMsg','请先读取对焦值或输入有效数值'); return; }
  applyFocusValue(current+delta*focusState.step);
}
$('btnFocusNear').onclick=()=>nudgeFocus(-1);
$('btnFocusFar').onclick=()=>nudgeFocus(1);
$('btnFocusAuto').onclick=enableAutofocus;
renderFocusState();

/* ---------------- 图像显示 / 连续流 / ROI ---------------- */
function showImageFrame(f){
  if(!f)return;
  viewingResult=false;
  if(f.image)$('canvas').src=`data:${f.mime||'image/jpeg'};base64,`+f.image;
  if(f.id){currentFrameId=f.id;currentFrameSession=f.session||currentFrameSession;currentFrame={...currentFrame,...f,image:undefined};}
  updateMeta();
}
function updateMeta(){
  const unit=$('f_targetUnit')?.value||'px';
  const cam=cameraSources.find(c=>String(c.id)===String(selectedCameraId));
  if($('frameMeta'))$('frameMeta').textContent=`帧 #${currentFrameId||'-'} · ${currentFrame?.source?sourceLabel(currentFrame.source):(cam?.name||'未连接')} · ${$('f_calibrated')?.checked?'毫米标定已启用':'未标定，仅像素'} · 判定 ${unit}`;
  if($('nodeBreadcrumb')&&selected.type!=='operator')$('nodeBreadcrumb').textContent=selected.type==='recipe'?'检测方案 / 基础判定':(cam?.name||'图像源 / 工业相机');
  if($('canvasBadge'))$('canvasBadge').textContent=previewing?'算子预览 · 已冻结当前帧':(viewingResult&&latestRecord?`检测结果 · 帧 #${latestRecord.frameId??'-'}`:(mjpegActive?'相机实时画面':(currentFrameId?`${sourceLabel(currentFrame?.source)} · 帧 #${currentFrameId}`:'等待图像')));
}
function startMjpeg(){
  if(!cameraSources.some(c=>c.connected))return;
  viewingResult=false;previewing=false;previewPaused=false;previewRequestSeq++;
  if(!mjpegActive){mjpegActive=true;$('canvas').src='/api/camera/stream?t='+Date.now();}
  $('btnReturnLive').hidden=true;updateMeta();
}
function stopMjpeg(){if(!mjpegActive)return;mjpegActive=false;$('canvas').removeAttribute('src');}
function freezePreview(){
  if(mjpegActive){stopMjpeg();post('/api/camera/preview-pause',{paused:true}).catch(()=>{});previewPaused=true;}
  $('btnReturnLive').hidden=!cameraSources.some(c=>c.connected);
}
async function grabFrameForAnalysis(){
  if(cameraSources.some(c=>c.connected)){
    const f=await post('/api/capture',{});
    showImageFrame(f);freezePreview();
    return f;
  }
  if(!currentFrameId){const f=await api('/api/frame').catch(()=>null);if(f?.id)showImageFrame(f);}
  return currentFrameId?{id:currentFrameId,session:currentFrameSession}:null;
}
$('btnReturnLive').onclick=async()=>{await post('/api/camera/preview-pause',{paused:false}).catch(()=>{});startMjpeg();};
$('canvas').onclick=()=>{if(mjpegActive)freezePreview();};
function canvasPoint(ev){
  const img=$('canvas'),rect=img.getBoundingClientRect();
  const nw=img.naturalWidth||currentFrame?.width||640,nh=img.naturalHeight||currentFrame?.height||480;
  const scale=Math.min(rect.width/nw,rect.height/nh),dw=nw*scale,dh=nh*scale;
  const ox=rect.left+(rect.width-dw)/2,oy=rect.top+(rect.height-dh)/2;
  return {x:Math.max(0,Math.min(nw,(ev.clientX-ox)/scale)),y:Math.max(0,Math.min(nh,(ev.clientY-oy)/scale)),nw,nh};
}
function startRoiDraw(op){
  freezePreview();$('roiHint').hidden=false;$('roiCanvas').classList.add('drawing');
  roiDrag={op,start:null,current:null};
}
function drawRoiOverlay(){
  const c=$('roiCanvas'),img=$('canvas'),rect=img.getBoundingClientRect(),shell=$('canvasShell').getBoundingClientRect();
  const dpr=window.devicePixelRatio||1;
  c.width=Math.max(1,rect.width*dpr);c.height=Math.max(1,rect.height*dpr);
  c.style.left=(rect.left-shell.left)+'px';c.style.top=(rect.top-shell.top)+'px';c.style.width=rect.width+'px';c.style.height=rect.height+'px';
  const ctx=c.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,rect.width,rect.height);
  const nw=img.naturalWidth||640,nh=img.naturalHeight||480,scale=Math.min(rect.width/nw,rect.height/nh);
  const ox=(rect.width-nw*scale)/2,oy=(rect.height-nh*scale)/2;
  const draw=(roi,color)=>{if(!roi?.width||!roi?.height)return;ctx.strokeStyle=color;ctx.lineWidth=2;ctx.setLineDash([6,4]);ctx.strokeRect(ox+roi.x*scale,oy+roi.y*scale,roi.width*scale,roi.height*scale);ctx.setLineDash([]);};
  if(selected.type==='operator'&&selectedOp()?.roi)draw(selectedOp().roi,'#3f8cff');
  if(roiDrag?.start&&roiDrag?.current){const s=roiDrag.start,e=roiDrag.current;draw({x:Math.min(s.x,e.x),y:Math.min(s.y,e.y),width:Math.abs(e.x-s.x),height:Math.abs(e.y-s.y)},'#e0a63c');}
  if(currentRecipe()?.roi?.width)draw(currentRecipe().roi,'#39c07d');
}
$('roiCanvas').onmousedown=ev=>{
  if(!roiDrag)return;const p=canvasPoint(ev);roiDrag.start=p;roiDrag.current=p;ev.preventDefault();
};
$('roiCanvas').onmousemove=ev=>{if(!roiDrag?.start)return;roiDrag.current=canvasPoint(ev);drawRoiOverlay();};
$('roiCanvas').onmouseup=ev=>{
  if(!roiDrag?.start)return;const end=canvasPoint(ev),s=roiDrag.start;
  const roi={x:Math.round(Math.min(s.x,end.x)),y:Math.round(Math.min(s.y,end.y)),width:Math.round(Math.abs(end.x-s.x)),height:Math.round(Math.abs(end.y-s.y))};
  if(roi.width>=4&&roi.height>=4){roiDrag.op.roi=roi;renderOperatorInspector();renderFlowTree();schedulePreview(true);}
  roiDrag=null;$('roiHint').hidden=true;$('roiCanvas').classList.remove('drawing');drawRoiOverlay();
};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&roiDrag){roiDrag=null;$('roiHint').hidden=true;$('roiCanvas').classList.remove('drawing');drawRoiOverlay();}});
window.addEventListener('resize',drawRoiOverlay);

/* ---------------- 检测 / 算子预览 ---------------- */
let inspecting=false;
async function inspect({capture=false}={}){
  if(inspecting)return;
  if(!currentFrameId&&!cameraSources.some(c=>c.connected)){
    $('verdict').textContent='无可用图像';$('verdict').className='ng';
    showFailure([{message:'请先连接相机、上传图片或生成仿真图，再执行检测。'}]);
    toast('没有可用图像，请先连接相机或上传图片','error');
    return;
  }
  inspecting=true;
  const buttons=[$('btnInspect'),$('btnCaptureInspect')];buttons.forEach(b=>b.disabled=true);
  $('verdict').textContent=capture||mjpegActive?'正在拍照…':'检测中…';$('verdict').className='';
  try{
    let frame=null;
    if(capture||mjpegActive||!currentFrameId)frame=await grabFrameForAnalysis();
    else freezePreview();
    const rec=await post('/api/inspect',{recipeId:curRecipe,recipe:recipePayload(),capture:false,expectedFrameId:frame?.id??currentFrameId??undefined,expectedFrameSession:frame?.session??currentFrameSession??undefined});
    previewing=false;showRecord(rec);await refreshRecords();updateMeta();
  }catch(e){
    $('verdict').textContent='未完成';$('verdict').className='ng';showFailure([{message:e.message}]);msg('camMsg',e.message);toast('检测失败：'+e.message,'error');
    if(e.code==='FRAME_CHANGED'){const f=e.body;if(f?.frameId){currentFrameId=f.frameId;currentFrameSession=f.frameSession;}await refreshState();}
  }finally{inspecting=false;buttons.forEach(b=>b.disabled=false);}
}
function showRecord(rec){
  if(!rec)return;latestRecord=rec;lastRecordId=rec.id;viewingResult=true;
  freezePreview();
  const v=$('verdict');v.textContent=rec.decision==='OK'?'合格':'不合格';v.className=rec.decision==='OK'?'ok':'ng';
  $('statParts').textContent='零件 '+rec.count;$('statDefects').textContent='缺陷 '+rec.defects;$('statTime').textContent='耗时 '+(rec.ms??0)+' ms';
  $('statSize').textContent=`${rec.width||'-'}×${rec.height||'-'} · ${unitOf(rec)}`;
  previewing=false;previewRequestSeq++;
  if(rec.image)$('canvas').src='data:image/jpeg;base64,'+rec.image;
  else if(rec.file)$('canvas').src='/api/images/'+encodeURIComponent(rec.file)+'?t='+encodeURIComponent(rec.id);
  currentFrameId=rec.frameId??currentFrameId;currentFrameSession=rec.frameSession||currentFrameSession;
  showFailure(rec.failureReasons||[],[...(rec.warnings||[]),rec.annotationError].filter(Boolean));updateMeta();drawRoiOverlay();
}
function showFailure(reasons,warnings=[]){
  const box=$('failureReasons');box.replaceChildren();box.hidden=!reasons.length;
  if(reasons.length){const b=document.createElement('b');b.textContent='处理建议：';box.append(b);reasons.forEach(r=>{const d=document.createElement('div');d.textContent='• '+(r.message||r.code||r);box.append(d);});}
  const w=$('recordWarnings');const list=warnings.filter(Boolean);w.hidden=!list.length;w.textContent=list.length?'⚠ '+list.join('；'):'';
}
$('btnInspect').onclick=()=>inspect();$('btnCaptureInspect').onclick=()=>inspect({capture:true});
$('btnCapture').onclick=async()=>{
  if(mjpegActive)freezePreview();
  try{const f=await post('/api/capture',{});showImageFrame(f);msg('camMsg',`已拍摄新帧 #${f.id}`,true);toast(`已拍摄新帧 #${f.id}`,'ok');}catch(e){msg('camMsg',e.message);toast('拍照失败：'+e.message,'error');}
};
async function loadImageFile(file){
  if(!file)return;
  if(file.type&&!file.type.startsWith('image/')){msg('camMsg','请选择图片文件（JPG/PNG/BMP/WebP）');toast('请选择图片文件','error');return;}
  const rd=new FileReader();
  rd.onload=async()=>{
    try{
      if(mjpegActive)freezePreview();
      const f=await post('/api/frame',{image:rd.result,filename:file.name});
      showImageFrame(f);msg('camMsg',`已载入图片帧 #${f.id}`,true);toast(`已载入 ${file.name} · 帧 #${f.id}`,'ok');
    }catch(e){msg('camMsg',e.message);toast('图片载入失败：'+e.message,'error');}
  };
  rd.onerror=()=>toast('图片读取失败，请重试','error');
  rd.readAsDataURL(file);
}
const uploadButton=$('btnUpload');
if(uploadButton)uploadButton.onclick=()=>$('fileInput')?.click();
if($('fileInput'))$('fileInput').onchange=ev=>{loadImageFile(ev.target.files[0]);ev.target.value='';};
const shell=$('canvasShell');
if(shell){
  const hint=$('dropHint');
  const isFileDrag=ev=>[...(ev.dataTransfer?.types||[])].includes('Files');
  const showHint=on=>{ if(hint)hint.hidden=!on; };
  ['dragenter','dragover'].forEach(type=>shell.addEventListener(type,ev=>{
    if(!isFileDrag(ev))return;
    ev.preventDefault();showHint(true);
  }));
  ['dragleave','dragend'].forEach(type=>shell.addEventListener(type,ev=>{ if(ev.target===shell)showHint(false); }));
  shell.addEventListener('drop',ev=>{
    if(!isFileDrag(ev)){showHint(false);return;}
    ev.preventDefault();showHint(false);
    const file=[...(ev.dataTransfer?.files||[])][0];
    if(file)loadImageFile(file);
  });
}
if($('btnSimShot'))$('btnSimShot').onclick=async()=>{try{if(mjpegActive)freezePreview();await post('/api/sim/shot',{scenario:$('simScenario')?.value||'ok'});const f=await api('/api/frame');showImageFrame(f);}catch(e){msg('camMsg',e.message);}};

function schedulePreview(force=false){
  clearTimeout(previewTimer);
  previewTimer=setTimeout(()=>runPreview(force),force?0:240);
}
async function runPreview(force=false){
  if(selected.type!=='operator'||!selectedOp())return;
  const seq=++previewRequestSeq;
  try{
    if(mjpegActive)await grabFrameForAnalysis();
    else if(!currentFrameId){const f=await api('/api/frame').catch(()=>null);if(f?.id)showImageFrame(f);}
    if(seq!==previewRequestSeq)return;
    if(!currentFrameId)return;
    const r=await post('/api/vision/preview',{recipeId:curRecipe,recipe:recipePayload()});
    if(seq!==previewRequestSeq)return;
    const op=selectedOp();const img=op&&r.previews?.[op._uid];
    viewingResult=false;previewing=true;
    if(img)$('canvas').src='data:image/jpeg;base64,'+img;
    else if(r.image)$('canvas').src='data:image/jpeg;base64,'+r.image;
    $('canvasBadge').textContent=op?`算子预览 · ${opName(op)}`:'流程预览';
    $('nodeBreadcrumb').textContent=op?`${opName(op)} / 中间结果`:'流程结果';
    updateMeta();requestAnimationFrame(drawRoiOverlay);
  }catch(e){if(force)msg('camMsg',e.message);}
}

/* ---------------- 记录与历史照片 ---------------- */
async function refreshRecords(){
  try{
    const p=new URLSearchParams({limit:'100'});if($('recDecision').value)p.set('decision',$('recDecision').value);if($('recSource').value)p.set('source',$('recSource').value);if($('recQuery').value.trim())p.set('q',$('recQuery').value.trim());
    const list=await api('/api/records?'+p);const body=$('recBody');body.replaceChildren();
    if(!list.length){const tr=document.createElement('tr');const td=document.createElement('td');td.colSpan=8;td.className='empty-row';td.textContent='暂无记录 — 连接相机拍照、上传图片或使用仿真测试后会自动生成';tr.append(td);body.append(tr);}
    list.forEach(r=>{const tr=document.createElement('tr');tr.dataset.id=r.id;
      const vals=[fmtTime(r.time),r.recipe,`<span class="decision-tag ${r.decision==='OK'?'ok':'ng'}">${r.decision==='OK'?'合格':'不合格'}</span>`,r.count,r.defects,`#${r.frameId??'-'} · ${sourceLabel(r.frameSource)}`,unitOf(r),`${r.ms} ms${r.persistError||r.plcError?' ⚠':''}`];
      vals.forEach((v,i)=>{const td=document.createElement('td');if(i===2)td.innerHTML=v;else td.textContent=v;tr.append(td);});body.append(tr);});
    const ok=list.filter(r=>r.decision==='OK').length,ng=list.length-ok;
    $('recTotal').textContent=`显示 ${list.length} 条 · 合格 ${ok} · 不合格 ${ng}`;
  }catch(e){msg('camMsg','记录查询失败：'+e.message);toast('记录查询失败：'+e.message,'error');}
}
$('btnRecSearch').onclick=refreshRecords;$('recDecision').onchange=refreshRecords;$('recSource').onchange=refreshRecords;
$('recQuery').addEventListener('keydown',e=>{ if(e.key==='Enter'){e.preventDefault();refreshRecords();} });
$('recBody').onclick=async e=>{const tr=e.target.closest('tr[data-id]');if(tr)openRecord(tr.dataset.id);};
async function openRecord(id){
  try{
    const r=await api('/api/records/'+id);showRecord(r);
    $('detailImg').src=r.image?'data:image/jpeg;base64,'+r.image:(r.file?'/api/images/'+r.file:'');
    const raw=$('detailRawLink');if(r.rawFile){raw.hidden=false;raw.href='/api/images/'+r.rawFile;}else raw.hidden=true;
    const info=$('detailInfo');info.replaceChildren();
    [fmtTime(r.time),`方案 ${r.recipe}`,`结果 ${r.decision==='OK'?'合格':'不合格'}`,`零件 ${r.count}`,`缺陷 ${r.defects}`,`${r.ms} ms`,`帧 #${r.frameId??'-'}`,`来源 ${sourceLabel(r.frameSource)}`,`相机 ${r.cameraId??'-'}`,`触发 ${r.trigger||'-'}`,...(r.dl?[`AI 分类 ${r.dl.display||r.dl.category} ${Math.round((r.dl.confidence||0)*1000)/10}%`]:[])].forEach(t=>{const s=document.createElement('span');s.textContent=t;info.append(s);});
    const box=$('detailMeasurements');box.replaceChildren();const note=document.createElement('div');note.className='hint';note.textContent=r.measurement?.message||'未标定，单位 px';box.append(note);
    if(r.parts?.length){const table=document.createElement('table');table.innerHTML='<thead><tr><th>#</th><th>中心 X/Y</th><th>直径</th><th>宽</th><th>高</th><th>圆形度</th><th>结果</th></tr></thead>';const tb=document.createElement('tbody');
      r.parts.forEach((p,i)=>{const tr=document.createElement('tr');[i+1,`${p.x}, ${p.y}`,`${p.diameter} ${p.unit||unitOf(r)}`,`${p.width} ${p.unit||unitOf(r)}`,`${p.height} ${p.unit||unitOf(r)}`,p.circularity,`${p.status==='OK'?'合格':'不合格'}${p.reasons?.length?'：'+p.reasons.map(x=>REASONS[x]||x).join('、'):''}`].forEach((v,j)=>{const td=document.createElement('td');td.textContent=v;if(j===6)td.className=p.status==='OK'?'ok':'ng';tr.append(td);});tb.append(tr);});table.append(tb);box.append(table);}
    $('detailModal').hidden=false;
  }catch(e){msg('camMsg',e.message);}
}
async function loadGallery(){
  try{
    const decision=$('galleryDecision').value;const list=await api('/api/records?limit=120'+(decision?'&decision='+decision:''));const grid=$('galleryGrid');grid.replaceChildren();
    $('galleryTotal').textContent=`最近 ${list.length} 张`;
    if(!list.length){
      const empty=document.createElement('div');empty.className='empty-state';
      empty.innerHTML='<span class="empty-icon">▧</span><b>暂无历史照片</b><span>完成一次拍照检测后，标注图会按时间归档到这里。</span>';
      grid.append(empty);return;
    }
    list.forEach(r=>{const card=document.createElement('div');card.className='gallery-card';card.title='打开记录';
      const img=document.createElement('img');img.loading='lazy';img.src=r.file?'/api/images/'+r.file:(r.id?'': '');
      const cap=document.createElement('div');cap.className='gallery-caption';cap.innerHTML=`<b class="${r.decision==='OK'?'ok':'ng'}">${r.decision==='OK'?'合格':'不合格'}</b><span></span>`;cap.querySelector('span').textContent=fmtTime(r.time);
      card.append(img,cap);card.onclick=()=>openRecord(r.id);grid.append(card);});
  }catch(e){msg('camMsg',e.message);}
}
$('galleryDecision').onchange=loadGallery;
$('btnExport').onclick=()=>location.href='/api/records.csv';$('btnExportVerbose').onclick=()=>location.href='/api/records.csv?verbose=1';$('btnExportJson').onclick=()=>location.href='/api/records.json?limit=2000';
$('btnClear').onclick=async()=>{if(!confirm('清空记录索引？图像归档文件不会删除。'))return;await api('/api/records',{method:'DELETE'});lastRecordId=null;await refreshRecords();};

/* ---------------- 标定 ---------------- */
function convertTargets(toUnit,scale){
  const f=Number(scale);if(!(f>0)||toUnit===mainTargetsUnit)return;const mul=toUnit==='mm'?f:1/f;
  $('f_targetDiameter').value=+(Number($('f_targetDiameter').value)*mul).toFixed(4);$('f_tolerance').value=+(Number($('f_tolerance').value)*mul).toFixed(4);mainTargetsUnit=toUnit;
}
$('f_targetUnit').onchange=()=>{const next=$('f_targetUnit').value;if(next==='mm'&&!$('f_calibrated').checked)msg('calMsg','请先计算并启用标定；启用后会自动换算主目标和公差');else convertTargets(next,$('f_pixelScale').value);updateMeta();};
$('f_calibrated').onchange=updateMeta;
$('btnCalibrate').onclick=async()=>{
  try{const r=await post('/api/calibration/pixel-scale',{pixelDistance:$('calPixelDistance').value,realDistance:$('calRealDistance').value,width:currentFrame?.width,height:currentFrame?.height,cameraId:currentFrame?.cameraId});calibrations.unshift(r);activeCalibrationResolution=r.resolution||null;
    $('f_pixelScale').value=r.pixelScale;convertTargets('mm',r.pixelScale);$('f_calibrated').checked=true;$('f_calibrated').dataset.calibrationId=r.id;$('f_targetUnit').value='mm';mainTargetsUnit='mm';msg('calMsg',`已保存：1px=${r.pixelScale}mm，主目标和公差已换算`,true);updateMeta();}catch(e){msg('calMsg',e.message);}
};
$('btnApplyCalibration').onclick=()=>{const c=calibrations[0];if(!c)return msg('calMsg','请先计算标定');$('f_pixelScale').value=c.pixelScale;activeCalibrationResolution=c.resolution||null;$('f_calibrated').checked=true;$('f_calibrated').dataset.calibrationId=c.id;$('f_targetUnit').value='mm';convertTargets('mm',c.pixelScale);msg('calMsg','已应用，请保存方案',true);};

/* ---------------- 自动 / 仿真 / 统计 / 通讯 / 模型 ---------------- */
$('btnAutoStart').onclick=async()=>{try{await post('/api/auto/start',{intervalMs:$('autoInterval').value,recipeId:curRecipe});autoRunning=true;autoWasRunning=true;freezePreview();$('btnAutoStart').disabled=true;$('btnAutoStop').disabled=false;updateHeaderStatus();toast('连续执行已启动','ok');}catch(e){msg('autoMsg',e.message);toast('连续执行启动失败：'+e.message,'error');}};
$('btnAutoStop').onclick=async()=>{await post('/api/auto/stop');autoRunning=false;autoWasRunning=false;$('btnAutoStart').disabled=false;$('btnAutoStop').disabled=true;if(cameraSources.some(c=>c.connected))startMjpeg();updateHeaderStatus();toast('连续执行已停止','info');};
async function refreshAuto(){try{const a=await api('/api/auto/status');autoRunning=a.running;if(a.running&&mjpegActive)freezePreview();if(!a.running&&autoWasRunning&&cameraSources.some(c=>c.connected))startMjpeg();autoWasRunning=a.running;
  $('btnAutoStart').disabled=a.running;$('btnAutoStop').disabled=!a.running;$('autoCount').textContent='已检 '+a.count;$('autoOk').textContent='合格 '+a.ok;$('autoNg').textContent='不合格 '+a.ng;$('autoErr').textContent=`错误 ${a.errors}`;if(a.lastError)msg('autoMsg',a.lastError);updateHeaderStatus();}catch{}}
$('btnSimStart').onclick=async()=>{try{await post('/api/sim/start',{intervalMs:$('simInterval').value,scenario:$('simScenario').value});$('btnSimStart').disabled=true;$('btnSimStop').disabled=false;}catch(e){msg('simMsg',e.message);}};
$('btnSimStop').onclick=async()=>{await post('/api/sim/stop');$('btnSimStart').disabled=false;$('btnSimStop').disabled=true;};
async function refreshSim(){try{const s=await api('/api/sim/status');$('simCount').textContent='已生成 '+s.count;$('simPlc').textContent='输出记录 '+s.plcWrites;$('btnSimStart').disabled=s.running;$('btnSimStop').disabled=!s.running;}catch{}}
async function refreshStats(){try{const r=currentRecipe();const s=await api('/api/stats?recipeId='+encodeURIComponent(r?.id||''));$('statsBox').innerHTML=`<div><b>${s.total}</b><span>总检测</span></div><div><b>${s.yield??'-'}%</b><span>良率</span></div><div><b>${s.ng}</b><span>不合格</span></div><div><b>${s.defects}</b><span>缺陷</span></div><div><b>${s.avgMs}</b><span>平均毫秒</span></div><div><b>${s.last24h}</b><span>24小时</span></div>`;}catch{}}
$('btnPlcConnect').onclick=async()=>{try{await post('/api/plc/connect',{host:$('plcHost').value,port:$('plcPort').value,unitId:$('plcUnit').value});msg('plcMsg','通信已连接',true);}catch(e){msg('plcMsg',e.message);}};
$('btnPlcDisconnect').onclick=async()=>{await post('/api/plc/disconnect');msg('plcMsg','已断开',true);};
$('btnPlcRead').onclick=async()=>{try{const r=await api(`/api/plc/read?address=${$('plcAddr').value}&length=${$('plcLen').value}`);$('plcVals').textContent=`保持寄存器 ${r.address}: ${r.data.join(', ')}`;}catch(e){msg('plcMsg',e.message);}};
async function loadModels(){try{const d=await api('/api/yolo/models');const sel=$('yoloModel');if(!sel)return;sel.replaceChildren();(d.models||[]).forEach(m=>sel.append(new Option(m.name,m.name)));if(!d.models?.length)sel.append(new Option('无本地模型',''));}catch{}}
async function loadTemplates(){try{const d=await api('/api/templates');templateList=d.templates||[];if(selected.type==='operator')renderOperatorInspector();}catch{templateList=[];}}
$('btnYoloDetect').onclick=async()=>{try{const r=await post('/api/yolo/detect',{model:$('yoloModel').value});if(r.image)$('canvas').src='data:image/jpeg;base64,'+r.image;msg('yoloMsg',`${r.count} 个目标 · ${r.ms} ms`,true);}catch(e){msg('yoloMsg',e.message);}};
$('btnOnnxDetect').onclick=async()=>{try{const model=$('yoloModel').value.replace(/\.pt$/,'.onnx');const r=await post('/api/yolo/detect-onnx',{onnx:model});if(r.image)$('canvas').src='data:image/jpeg;base64,'+r.image;msg('yoloMsg',`${r.count} 个目标 · ${r.ms} ms`,true);}catch(e){msg('yoloMsg',e.message);}};
$('btnExportOnnx').onclick=async()=>{try{msg('yoloMsg','导出中，请稍候…',true);const r=await post('/api/yolo/export-onnx',{model:$('yoloModel').value});msg('yoloMsg','已导出 '+r.onnx.split(/[\\/]/).pop(),true);}catch(e){msg('yoloMsg',e.message);}};

/* ---------------- 状态轮询 ---------------- */
async function refreshState(){
  try{
    const s=await api('/api/state?afterFrame='+currentFrameId);
    const oldPositions=Object.fromEntries(cameraSources.map(c=>[c.id,c.position]));
    cameraSources=(s.cameraSources||[]).map(c=>({...c,position:oldPositions[c.id]||c.position}));
    drawFlowWires();renderCameraList();renderCameraInspector();
    const cam=cameraSources.find(c=>c.connected);
    if(cam){
      selectedCameraId=selectedCameraId??cam.id;
      const key=String(cam.id);
      if(lastSyncedCameraId!==key&&!viewingResult&&!previewing){
        lastSyncedCameraId=key;
        if(s.frame?.id){currentFrameId=s.frame.id;currentFrameSession=s.frame.session;currentFrame={...s.frame,image:undefined};updateMeta();}
      }
      if(!mjpegActive&&!viewingResult&&!previewing&&!inspecting)startMjpeg();
    }else{lastSyncedCameraId=null;if(mjpegActive)stopMjpeg();}
    if(s.frame?.id&&!currentFrameId){currentFrameId=s.frame.id;currentFrameSession=s.frame.session;currentFrame={...s.frame,image:undefined};updateMeta();}
    if(s.frame&&!mjpegActive&&!viewingResult&&!previewing&&s.frame.image)showImageFrame(s.frame);
    if(s.last&&s.last.id!==lastRecordId){if(lastRecordId){const full=await api('/api/records/'+s.last.id).catch(()=>null);if(full)showRecord(full);}else lastRecordId=s.last.id;}
    updateMeta();updateHeaderStatus();syncFocusWithCamera();
  }catch{}
}

/* ---------------- 运行环境自检告警 ---------------- */
async function checkHealth(){
  const banner=$('healthBanner'); if(!banner)return;
  try{
    const r=await fetch('/api/health'); if(r.status===401)return;
    const h=await r.json();
    const problems=[...(h.missing||[]),...(h.warnings||[])];
    if(h.ok&&!problems.length){banner.hidden=true;banner.replaceChildren();return;}
    banner.hidden=false;
    banner.replaceChildren();
    const title=document.createElement('b');
    title.textContent=h.ok?'环境告警：':'环境不可用：';
    const text=document.createElement('span');
    text.textContent=problems.join('；');
    const detail=document.createElement('button');
    detail.className='ghost small';detail.textContent='详情';detail.onclick=async()=>{
      const x=await api('/api/health?refresh=1').catch(()=>null); if(!x)return;
      const pre=document.createElement('pre');
      pre.style.cssText='flex-basis:100%;white-space:pre-wrap;margin:6px 0 0;font-size:11px';
      pre.textContent=JSON.stringify({python:x.python,packages:x.packages,models:x.models},null,2);
      banner.append(pre);
    };
    banner.append(title,text,detail);
  }catch{ /* 自检失败不阻塞界面 */ }
}

/* ---------------- 数据集与分类训练 ---------------- */
function openDatasetModal(tab='annotate'){
  const modal=$('datasetModal');if(!modal)return;
  modal.hidden=false;switchDsTab(tab);
  loadDatasets().catch(e=>msg('dsHeadMsg',e.message));
  loadAllModels().catch(()=>{});
}
function closeDatasetModal(){ const m=$('datasetModal');if(m)m.hidden=true; }
function switchDsTab(tab){
  document.querySelectorAll('.ds-tab').forEach(b=>b.classList.toggle('active',b.dataset.dstab===tab));
  document.querySelectorAll('.ds-page').forEach(p=>p.hidden=p.dataset.dspage!==tab);
  if(tab==='train')renderTrainPanel();
  if(tab==='models')loadAllModels().catch(e=>msg('dsModelMsg',e.message));
}
function dsSourceLabel(source){ return ({upload:'本地图片',folder:'文件夹',history:'历史记录',sim:'仿真'})[source]||source||'未知'; }
async function refreshDatasetSummaries(){
  try{
    const r=await api('/api/datasets');dsListCache=r.datasets||[];renderDatasetList();
  }catch{/* 列表刷新失败不覆盖当前数据集状态 */}
}
async function loadDatasets(){
  const r=await api('/api/datasets');dsListCache=r.datasets||[];renderDatasetList();
  if(!dsListCache.length){dsCurrent=null;dsSelectedIds.clear();renderDataset();return;}
  if(!dsCurrent||!dsListCache.some(d=>d.id===dsCurrent.id)){await selectDataset(dsListCache[0].id,false);return;}
  await selectDataset(dsCurrent.id,false);
}
async function selectDataset(id,refreshList=true){
  const ds=await api('/api/datasets/'+encodeURIComponent(id));
  dsCurrent=ds;dsSelectedIds.clear();dsActiveCategory=ds.categories[0]?.id||null;
  dsTrainSelected=new Set(ds.categories.filter(c=>c.count>0).map(c=>c.id));
  dsHistorySelected.clear();
  renderDataset();
  if(refreshList)refreshDatasetSummaries();
}
function renderDatasetList(){
  const box=$('dsList');if(!box)return;box.replaceChildren();
  if(!dsListCache.length){const hint=document.createElement('div');hint.className='hint';hint.textContent='还没有数据集，点击上方新建。';box.append(hint);return;}
  dsListCache.forEach(d=>{
    const b=document.createElement('button');b.className='ds-dataset-item'+(dsCurrent?.id===d.id?' active':'');
    const name=document.createElement('b');name.textContent=d.name;
    const meta=document.createElement('small');meta.textContent=`${d.labeled}/${d.total} 已标注 · ${d.categories.length} 类`;
    const bar=document.createElement('div');bar.className='ds-mini-bar';const fill=document.createElement('i');fill.style.width=(d.percent||0)+'%';bar.append(fill);
    b.append(name,meta,bar);b.onclick=()=>selectDataset(d.id).catch(e=>msg('dsHeadMsg',e.message));
    b.title=d.name;box.append(b);
  });
}
function renderDataset(){
  const ds=dsCurrent;
  $('dsTitle').textContent=ds?ds.name:'未选择数据集';
  $('dsSubtitle').textContent=ds?`${ds.images.length} 张图片 · ${ds.categories.length} 个类别 · 更新于 ${fmtTime(ds.updatedAt)}`:'请先新建或选择左侧数据集';
  $('btnDsRename').disabled=!ds;$('btnDsDelete').disabled=!ds;
  const stats=ds?.stats;
  const percent=stats?.percent||0;
  $('dsProgressFill').style.width=percent+'%';
  $('dsProgressText').textContent=stats?`已标注 ${stats.labeled} / ${stats.total}（${percent}%）`:'已标注 0 / 0';
  renderCategories();
  renderGrid();
  renderTrainPanel();
}
function renderCategories(){
  const box=$('dsCats');if(!box)return;box.replaceChildren();
  if(!dsCurrent)return;
  dsCurrent.stats.categories.forEach(cat=>{
    const b=document.createElement('button');b.className='ds-cat-chip'+(dsActiveCategory===cat.id?' active':'');
    const dot=document.createElement('i');dot.className='dot';dot.style.background=cat.color;
    const name=document.createElement('span');name.textContent=cat.name;
    const count=document.createElement('span');count.className='count';count.textContent=cat.count;
    b.append(dot,name,count);
    b.onclick=()=>assignCategory(cat.id);
    b.title=`标注为 ${cat.name}（已选图片时批量生效）`;
    box.append(b);
  });
  const clear=document.createElement('button');clear.className='ds-cat-chip';clear.textContent='清除标注';
  clear.onclick=()=>assignCategory(null);box.append(clear);
  if(!$('dsCatEditor').hidden)renderCategoryEditor();
}
async function assignCategory(categoryId){
  if(!dsCurrent)return;
  if(!dsSelectedIds.size){
    dsActiveCategory=categoryId;renderCategories();
    toast(categoryId?`已选中类别“${dsCurrent.categories.find(c=>c.id===categoryId)?.name||categoryId}”，请勾选图片后再点类别完成标注`:'已取消类别选择','info');
    return;
  }
  try{
    const res=await post(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/annotate`,{imageIds:[...dsSelectedIds],categoryId});
    dsCurrent=res.dataset;dsSelectedIds.clear();dsActiveCategory=categoryId;
    renderDataset();refreshDatasetSummaries();
    toast(categoryId?`已标注 ${res.changed} 张图片`:`已清除 ${res.changed} 张图片的标注`,'ok');
  }catch(e){msg('dsImportMsg',e.message);toast('标注失败：'+e.message,'error');}
}
function renderCategoryEditor(){
  const box=$('dsCatEditor');if(!box||!dsCurrent)return;box.replaceChildren();
  dsCurrent.categories.forEach(cat=>{
    const row=document.createElement('div');row.className='ds-cat-row-edit';
    const color=document.createElement('input');color.type='color';color.value=cat.color;color.title='类别颜色';
    const name=document.createElement('input');name.type='text';name.value=cat.name;name.maxLength=40;
    const save=document.createElement('button');save.className='ghost small';save.textContent='保存';
    save.onclick=async()=>{try{const r=await api(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/categories/${encodeURIComponent(cat.id)}`,{method:'PATCH',body:JSON.stringify({name:name.value,color:color.value})});dsCurrent=r.dataset;renderDataset();refreshDatasetSummaries();toast('类别已更新','ok');}catch(e){msg('dsImportMsg',e.message);}};
    const del=document.createElement('button');del.className='danger small';del.textContent='删除';
    del.onclick=async()=>{if(!confirm(`删除类别“${cat.name}”？该类别下的图片会变为未标注。`))return;try{const r=await api(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/categories/${encodeURIComponent(cat.id)}`,{method:'DELETE'});dsCurrent=r.dataset;renderDataset();refreshDatasetSummaries();toast('类别已删除','info');}catch(e){msg('dsImportMsg',e.message);}};
    row.append(color,name,save,del);box.append(row);
  });
  const add=document.createElement('div');add.className='ds-cat-row-edit';
  const color=document.createElement('input');color.type='color';color.value='#4c8dff';
  const name=document.createElement('input');name.type='text';name.placeholder='新类别名称，如：划痕';name.maxLength=40;
  const btn=document.createElement('button');btn.className='primary small';btn.textContent='添加类别';
  btn.onclick=async()=>{try{const r=await post(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/categories`,{name:name.value,color:color.value});dsCurrent=r.dataset;renderDataset();refreshDatasetSummaries();toast('类别已添加','ok');}catch(e){msg('dsImportMsg',e.message);}};
  add.append(color,name,btn);box.append(add);
}
function renderGrid(){
  const grid=$('dsGrid');if(!grid)return;grid.replaceChildren();
  const empty=$('dsEmpty');
  if(!dsCurrent){if(empty){empty.style.display='flex';empty.innerHTML='<b>未选择数据集</b><span>先在左侧新建或选择数据集。</span>';}return;}
  const onlyUnlabeled=$('dsOnlyUnlabeled').checked;
  const source=$('dsSourceFilter').value;
  const images=dsCurrent.images.filter(img=>(!onlyUnlabeled||!img.categoryId)&&(!source||img.source===source));
  $('dsSelCount').textContent=dsSelectedIds.size?`已选 ${dsSelectedIds.size} 张`:'未选择图片';
  $('btnDsDeleteImages').disabled=!dsSelectedIds.size;
  if(!images.length){
    if(empty){empty.style.display='flex';empty.innerHTML=dsCurrent.images.length?'<b>没有符合筛选条件的图片</b><span>关闭“只看未标注”或切换来源试试。</span>':'<b>数据集还没有图片</b><span>从本地、文件夹或历史记录导入原图后开始标注。</span>';}
    return;
  }
  if(empty)empty.style.display='none';
  images.forEach(img=>{
    const card=document.createElement('div');card.className='ds-card'+(dsSelectedIds.has(img.id)?' selected':'');
    card.title=`${img.name}\n${img.width||'?'}×${img.height||'?'} · ${dsSourceLabel(img.source)}`;
    const check=document.createElement('input');check.type='checkbox';check.className='ds-card-check';check.checked=dsSelectedIds.has(img.id);
    check.onclick=ev=>{ev.stopPropagation();toggleDsSelect(img.id);};
    const pic=document.createElement('img');pic.loading='lazy';pic.src=img.url;pic.alt=img.name;
    const badge=document.createElement('span');badge.className='ds-card-badge'+(img.category?'':' ds-card-unlabeled');
    badge.textContent=img.category?.name||'未标注';
    if(img.category)badge.style.background=img.category.color;
    const label=document.createElement('span');label.className='ds-card-name';label.textContent=img.name;
    card.append(check,pic,badge,label);
    card.onclick=()=>toggleDsSelect(img.id);
    grid.append(card);
  });
}
function toggleDsSelect(id){
  if(dsSelectedIds.has(id))dsSelectedIds.delete(id);else dsSelectedIds.add(id);
  renderGrid();
}
async function readFileBase64(file){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result||'').replace(/^data:[^;]+;base64,/,''));
    reader.onerror=()=>reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}
async function importFiles(fileList,source){
  if(!dsCurrent){toast('请先选择数据集','error');return;}
  const files=[...fileList].filter(f=>/\.(jpe?g|png|bmp|webp)$/i.test(f.name));
  if(!files.length){msg('dsImportMsg','没有可导入的图片（支持 JPG/PNG/BMP/WebP）');return;}
  let added=0;const skipped=[];
  msg('dsImportMsg',`正在导入 0/${files.length}…`,true);
  for(let i=0;i<files.length;i+=4){
    const batch=files.slice(i,i+4);const images=[];
    for(const file of batch){
      if(file.size>18*1024*1024){skipped.push({name:file.name,reason:'超过 18MB'});continue;}
      try{images.push({name:source==='folder'?(file.webkitRelativePath||file.name):file.name,data:await readFileBase64(file)});}
      catch(e){skipped.push({name:file.name,reason:e.message});}
    }
    if(images.length){
      try{
        const res=await post(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/images`,{images,source});
        dsCurrent=res.dataset;added+=res.added.length;skipped.push(...res.skipped);
      }catch(e){skipped.push(...batch.map(f=>({name:f.name,reason:e.message})));}
    }
    msg('dsImportMsg',`正在导入 ${Math.min(i+4,files.length)}/${files.length}，已加入 ${added} 张…`,true);
  }
  dsSelectedIds.clear();renderDataset();refreshDatasetSummaries();
  const detail=skipped.length?`，跳过 ${skipped.length} 张（${skipped.slice(0,2).map(s=>`${s.name}: ${s.reason}`).join('；')}）`:'';
  msg('dsImportMsg',`导入完成：新增 ${added} 张${detail}`,added>0);
  if(added>0)toast(`已导入 ${added} 张图片`,'ok');
}
async function openHistoryPanel(){
  const panel=$('dsHistoryPanel');if(!panel)return;
  panel.hidden=false;
  if(!dsHistoryRecords.length)await loadHistoryRecords();
}
async function loadHistoryRecords(){
  if(!dsCurrent)return;
  const decision=$('dsHistoryDecision').value;
  try{
    dsHistoryRecords=await api('/api/records?limit=48'+(decision?'&decision='+decision:''));
    dsHistorySelected.clear();renderHistoryRecords();
  }catch(e){msg('dsHistoryMsg',e.message);}
}
function renderHistoryRecords(){
  const grid=$('dsHistoryGrid');if(!grid)return;grid.replaceChildren();
  if(!dsHistoryRecords.length){const hint=document.createElement('div');hint.className='hint';hint.textContent='没有历史记录，先完成一次检测。';grid.append(hint);return;}
  dsHistoryRecords.forEach(r=>{
    const file=r.rawFile||r.file;
    const card=document.createElement('div');card.className='ds-history-card'+(dsHistorySelected.has(r.id)?' selected':'');
    const check=document.createElement('input');check.type='checkbox';check.disabled=!file;check.checked=dsHistorySelected.has(r.id);
    const pic=document.createElement('img');pic.loading='lazy';if(file)pic.src='/api/images/'+encodeURIComponent(file);else pic.alt='无归档图';
    const cap=document.createElement('span');cap.textContent=`${r.decision==='OK'?'合格':'不合格'} · ${fmtTime(r.time)}`;
    check.onclick=ev=>{ev.stopPropagation();if(!file)return;if(dsHistorySelected.has(r.id))dsHistorySelected.delete(r.id);else dsHistorySelected.add(r.id);renderHistoryRecords();};
    card.onclick=()=>{if(!file)return;if(dsHistorySelected.has(r.id))dsHistorySelected.delete(r.id);else dsHistorySelected.add(r.id);renderHistoryRecords();};
    card.append(check,pic,cap);card.title=file?`记录 ${r.id}`:'该记录没有归档原图，无法导入';
    grid.append(card);
  });
}
async function importHistoryRecords(){
  if(!dsCurrent)return;
  if(!dsHistorySelected.size)return msg('dsHistoryMsg','请先勾选历史记录');
  try{
    const res=await post(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/from-records`,{recordIds:[...dsHistorySelected]});
    dsCurrent=res.dataset;dsHistorySelected.clear();renderDataset();refreshDatasetSummaries();renderHistoryRecords();
    const detail=res.skipped?.length?`，跳过 ${res.skipped.length} 条（${res.skipped.slice(0,2).map(s=>s.reason).join('；')}）`:'';
    msg('dsHistoryMsg',`已导入 ${res.added.length} 张原图${detail}`,res.added.length>0);
    if(res.added.length)toast(`已从历史记录导入 ${res.added.length} 张`,'ok');
  }catch(e){msg('dsHistoryMsg',e.message);}
}
function renderTrainPanel(){
  const modelSel=$('dsTrainModel');
  if(modelSel){
    const keep=modelSel.value;modelSel.replaceChildren();
    modelSel.append(new Option('＋ 新建模型',''));
    classifierModels.forEach(m=>modelSel.append(new Option(`${m.name}（当前 v${m.activeVersion??'-'}）`,m.id)));
    if(keep&&[...modelSel.options].some(o=>o.value===keep))modelSel.value=keep;
  }
  const nameInput=$('dsTrainName');
  if(nameInput&&!nameInput.value&&dsCurrent)nameInput.value=`${dsCurrent.name}-分类`;
  const pick=$('dsClassPick');if(!pick)return;pick.replaceChildren();
  if(!dsCurrent){pick.innerHTML='<div class="hint">请先选择数据集。</div>';return;}
  if(!dsCurrent.stats.categories.some(c=>c.count>0)){pick.innerHTML='<div class="hint">还没有已标注图片，请先在“标注”页完成标注。</div>';return;}
  dsCurrent.stats.categories.forEach(cat=>{
    const line=document.createElement('label');line.className='ds-class-line';
    const dot=document.createElement('i');dot.className='dot';dot.style.background=cat.color;
    const name=document.createElement('b');name.textContent=cat.name;
    const count=document.createElement('span');count.textContent=`${cat.count} 张`;
    const check=document.createElement('input');check.type='checkbox';check.disabled=cat.count===0;check.checked=dsTrainSelected.has(cat.id);
    check.onchange=()=>{if(check.checked)dsTrainSelected.add(cat.id);else dsTrainSelected.delete(cat.id);};
    line.append(dot,name,count,check);pick.append(line);
  });
}
function renderTrainProgress(job){
  const box=$('dsTrainProgressBox');if(!box)return;
  box.hidden=!job;
  if(!job)return;
  $('dsTrainFill').style.width=(job.progress||0)+'%';
  const acc=job.trainAccuracy!=null?`训练 ${(job.trainAccuracy*100).toFixed(1)}%`:'';
  const val=job.valAccuracy!=null?`验证 ${(job.valAccuracy*100).toFixed(1)}%`:'';
  $('dsTrainText').textContent=[`${job.epoch||0}/${job.epochs||0} 轮`,job.loss!=null?`loss ${Number(job.loss).toFixed(4)}`:null,acc,val].filter(Boolean).join(' · ');
}
function renderTrainMetrics(job){
  const box=$('dsTrainResult');if(!box)return;
  if(!job||!job.metrics){box.innerHTML='<div class="empty-state compact"><b>等待训练</b><span>选择类别并开始训练后，这里显示训练/验证准确率与混淆矩阵。</span></div>';return;}
  const m=job.metrics;const pct=v=>v==null?'—':(v*100).toFixed(1)+'%';
  const classes=job.classes||[];const matrix=job.confusionMatrix||[];
  box.innerHTML=`<div class="ds-metrics">
    <div class="ds-metric-grid">
      <div class="ds-metric"><span>验证准确率</span><b>${pct(m.accuracy)}</b></div>
      <div class="ds-metric"><span>训练准确率</span><b>${pct(m.trainAccuracy)}</b></div>
      <div class="ds-metric"><span>宏平均召回</span><b>${pct(m.macroRecall)}</b></div>
    </div>
    <div class="hint">样本 ${job.samples??'-'} · 训练 ${job.trainSamples??'-'} / 验证 ${job.valSamples??'-'} · 最佳轮次 ${m.bestEpoch??'-'}</div>
    <div class="param-section-title" style="margin:8px 0 4px">混淆矩阵（行=实际，列=预测）</div>
    <table class="ds-confusion"><thead><tr><th>实际\\预测</th>${classes.map(c=>`<th>${esc(c.name)}</th>`).join('')}</tr></thead>
    <tbody>${classes.map((c,i)=>`<tr><th>${esc(c.name)}</th>${classes.map((_,j)=>`<td class="${i===j?'hit':'miss'}">${matrix[i]?.[j]??0}</td>`).join('')}</tr>`).join('')}</tbody></table>
    <div class="hint">颜色：绿色为正确分类，红色为误判。</div>
  </div>`;
}
async function startTraining(){
  if(!dsCurrent)return msg('dsTrainMsg','请先选择数据集');
  const categoryIds=[...dsTrainSelected];
  if(categoryIds.length<2)return msg('dsTrainMsg','至少勾选 2 个有标注图片的类别');
  const modelId=$('dsTrainModel').value||null;
  const modelName=$('dsTrainName').value.trim();
  if(!modelId&&!modelName)return msg('dsTrainMsg','请填写模型名称');
  $('btnDsTrain').disabled=true;$('btnDsCancelTrain').hidden=false;msg('dsTrainMsg','正在启动训练…',true);
  try{
    const res=await post('/api/ai/train',{datasetId:dsCurrent.id,categoryIds,modelId,modelName,split:$('dsSplit').value,epochs:$('dsEpochs').value,inputSize:$('dsInputSize').value});
    dsTrainJob=res.job;renderTrainProgress(dsTrainJob);pollTrainJob();
  }catch(e){$('btnDsTrain').disabled=false;$('btnDsCancelTrain').hidden=true;msg('dsTrainMsg',e.message);}
}
async function pollTrainJob(){
  clearTimeout(dsTrainTimer);
  if(!dsTrainJob)return;
  try{
    const job=await api('/api/ai/train/'+encodeURIComponent(dsTrainJob.id));dsTrainJob=job;
    renderTrainProgress(job);
    if(job.status==='running'){msg('dsTrainMsg',job.message||'训练中…',true);dsTrainTimer=setTimeout(pollTrainJob,600);return;}
    $('btnDsTrain').disabled=false;$('btnDsCancelTrain').hidden=true;
    if(job.status==='completed'){
      msg('dsTrainMsg',job.message||'训练完成',true);renderTrainMetrics(job);
      await loadAllModels();refreshDatasetSummaries();
      toast('训练完成，模型已注册并发布','ok');
    }else if(job.status==='cancelled'){
      msg('dsTrainMsg','训练已取消');renderTrainMetrics(job);
    }else{
      msg('dsTrainMsg','训练失败：'+(job.error||'未知错误'));renderTrainMetrics(job);
      toast('训练失败：'+(job.error||'未知错误'),'error',5000);
    }
  }catch(e){$('btnDsTrain').disabled=false;$('btnDsCancelTrain').hidden=true;msg('dsTrainMsg',e.message);}
}
async function cancelTraining(){
  if(!dsTrainJob)return;
  try{await post(`/api/ai/train/${encodeURIComponent(dsTrainJob.id)}/cancel`);}catch(e){msg('dsTrainMsg',e.message);}
}
async function loadAllModels(){
  const r=await api('/api/ai/models');classifierModels=r.models||[];
  renderModels();
  if(selected.type==='operator'&&selectedOp()?.id==='dlClassify')renderOperatorInspector();
}
function renderModels(){
  const box=$('dsModels');if(!box)return;box.replaceChildren();
  if(!classifierModels.length){
    box.innerHTML='<div class="empty-state compact"><b>还没有分类模型</b><span>在“训练”页完成一次训练后，模型会自动注册到这里，并可发布、回滚、导出 ONNX。</span></div>';
    return;
  }
  classifierModels.forEach(model=>{
    const card=document.createElement('div');card.className='ds-model-card';
    const head=document.createElement('div');head.className='ds-model-head';
    const title=document.createElement('div');
    title.innerHTML=`<b>${esc(model.name)}</b> <span class="ds-badge ${model.activeVersion!=null?'active':''}">当前 v${model.activeVersion??'-'}</span><div class="hint">${esc(model.id)} · ${model.versions.length} 个版本</div>`;
    const actions=document.createElement('div');actions.className='row';
    if(model.versions.length>1){
      const rollback=document.createElement('button');rollback.className='ghost small';rollback.textContent='回滚上一版';
      rollback.onclick=async()=>{try{const r=await post(`/api/ai/models/${encodeURIComponent(model.id)}/rollback`);toast(`已回滚到 v${r.rolledBackTo}`,'ok');await loadAllModels();}catch(e){msg('dsModelMsg',e.message);toast('回滚失败：'+e.message,'error');}};
      actions.append(rollback);
    }
    head.append(title,actions);card.append(head);
    const table=document.createElement('table');table.className='ds-version-table';
    table.innerHTML='<thead><tr><th>版本</th><th>验证准确率</th><th>数据集</th><th>时间</th><th>状态</th><th>操作</th></tr></thead>';
    const tbody=document.createElement('tbody');
    model.versions.forEach(v=>{
      const tr=document.createElement('tr');
      const acc=v.metrics?.accuracy;
      tr.innerHTML=`<td>v${v.version}</td><td class="num">${acc==null?'—':(acc*100).toFixed(1)+'%'}</td><td>${esc(v.datasetName||'-')}</td><td>${fmtTime(v.createdAt)}</td><td>${v.version===model.activeVersion?'<span class="ds-badge active">已发布</span>':'<span class="ds-badge">历史</span>'}</td>`;
      const td=document.createElement('td');const row=document.createElement('div');row.className='row';
      if(v.version!==model.activeVersion){
        const pub=document.createElement('button');pub.className='primary small';pub.textContent='发布';
        pub.onclick=async()=>{try{await post(`/api/ai/models/${encodeURIComponent(model.id)}/publish`,{version:v.version});toast(`已发布 v${v.version}`,'ok');await loadAllModels();}catch(e){msg('dsModelMsg',e.message);}};
        row.append(pub);
      }
      const exp=document.createElement('button');exp.className='ghost small';exp.textContent='导出 ONNX';
      exp.onclick=async()=>{try{const r=await post(`/api/ai/models/${encodeURIComponent(model.id)}/export`,{version:v.version});toast('已导出 '+r.file,'ok');location.href=r.download;}catch(e){msg('dsModelMsg',e.message);}};
      const dl=document.createElement('a');dl.className='ghost small';dl.style.cssText='padding:3px 7px;border:1px solid var(--line-strong);border-radius:6px;font-size:10.5px;text-decoration:none;color:var(--txt)';dl.textContent='下载';dl.href=`/api/ai/models/${encodeURIComponent(model.id)}/versions/${v.version}/download`;
      row.append(exp,dl);td.append(row);tr.append(td);tbody.append(tr);
    });
    table.append(tbody);card.append(table);box.append(card);
  });
}
$('btnDatasetMenu').onclick=()=>openDatasetModal('annotate');
$('btnDatasetClose').onclick=closeDatasetModal;
$('datasetModal').onclick=ev=>{if(ev.target===$('datasetModal'))closeDatasetModal();};
document.querySelectorAll('.ds-tab').forEach(b=>b.onclick=()=>switchDsTab(b.dataset.dstab));
$('btnDsNew').onclick=async()=>{
  const name=prompt('新建数据集名称','检测数据集');if(!name)return;
  try{const ds=await post('/api/datasets',{name});dsCurrent=null;await loadDatasets();await selectDataset(ds.id);toast('数据集已创建','ok');}catch(e){msg('dsHeadMsg',e.message);}
};
$('btnDsRename').onclick=async()=>{
  if(!dsCurrent)return;const name=prompt('重命名数据集',dsCurrent.name);if(!name||name===dsCurrent.name)return;
  try{const r=await api('/api/datasets/'+encodeURIComponent(dsCurrent.id),{method:'PATCH',body:JSON.stringify({name})});dsCurrent=r;renderDataset();refreshDatasetSummaries();toast('已重命名','ok');}catch(e){msg('dsImportMsg',e.message);}
};
$('btnDsDelete').onclick=async()=>{
  if(!dsCurrent)return;if(!confirm(`删除数据集“${dsCurrent.name}”及其全部图片？此操作不可撤销。`))return;
  try{await api('/api/datasets/'+encodeURIComponent(dsCurrent.id),{method:'DELETE'});dsCurrent=null;dsSelectedIds.clear();await loadDatasets();toast('数据集已删除','info');}catch(e){msg('dsHeadMsg',e.message);}
};
$('dsFileInput').onchange=async e=>{await importFiles(e.target.files,'upload');e.target.value='';};
$('dsFolderInput').onchange=async e=>{await importFiles(e.target.files,'folder');e.target.value='';};
$('btnDsRefresh').onclick=()=>loadDatasets().catch(e=>msg('dsImportMsg',e.message));
$('btnDsHistory').onclick=openHistoryPanel;
$('btnDsHistoryClose').onclick=()=>{$('dsHistoryPanel').hidden=true;};
$('btnDsHistoryLoad').onclick=loadHistoryRecords;
$('dsHistoryDecision').onchange=loadHistoryRecords;
$('btnDsHistoryImport').onclick=importHistoryRecords;
$('btnDsHistoryAll').onclick=()=>{dsHistoryRecords.forEach(r=>{if(r.rawFile||r.file)dsHistorySelected.add(r.id);});renderHistoryRecords();};
$('btnDsHistoryNone').onclick=()=>{dsHistorySelected.clear();renderHistoryRecords();};
$('dsOnlyUnlabeled').onchange=renderGrid;
$('dsSourceFilter').onchange=renderGrid;
$('btnDsSelectVisible').onclick=()=>{
  const only=$('dsOnlyUnlabeled').checked,source=$('dsSourceFilter').value;
  dsCurrent?.images.filter(img=>(!only||!img.categoryId)&&(!source||img.source===source)).forEach(img=>dsSelectedIds.add(img.id));
  renderGrid();
};
$('btnDsClearSel').onclick=()=>{dsSelectedIds.clear();renderGrid();};
$('btnDsDeleteImages').onclick=async()=>{
  if(!dsCurrent||!dsSelectedIds.size)return;if(!confirm(`删除所选 ${dsSelectedIds.size} 张图片？`))return;
  try{const r=await api(`/api/datasets/${encodeURIComponent(dsCurrent.id)}/images`,{method:'DELETE',body:JSON.stringify({imageIds:[...dsSelectedIds]})});dsCurrent=r.dataset;dsSelectedIds.clear();renderDataset();refreshDatasetSummaries();toast(`已删除 ${r.removed} 张图片`,'info');}catch(e){msg('dsImportMsg',e.message);}
};
$('btnDsCatManage').onclick=()=>{const box=$('dsCatEditor');box.hidden=!box.hidden;if(!box.hidden)renderCategoryEditor();};
$('dsTrainModel').onchange=()=>{
  const model=classifierModels.find(m=>m.id===$('dsTrainModel').value);
  if(model)$('dsTrainName').value=model.name;
};
$('btnDsTrain').onclick=startTraining;
$('btnDsCancelTrain').onclick=cancelTraining;
$('btnDsModelsRefresh').onclick=()=>loadAllModels().catch(e=>msg('dsModelMsg',e.message));
loadAllModels().catch(()=>{});

/* ---------------- 启动 ---------------- */
(async function init(){
  try{
    checkHealth();
    if($('btnLogout'))$('btnLogout').onclick=async()=>{try{await post('/api/logout');}finally{location.replace('/login');}};
    await loadOperators();await loadRecipes();await refreshCameras();await refreshState();
    api('/api/calibrations').then(d=>calibrations=d.calibrations||[]).catch(()=>{});
    loadModels();loadTemplates();refreshRecords();refreshHeaderStats();
    selectInspector('camera');
    setInterval(()=>{if(!document.hidden)refreshState();},3000);
    setInterval(refreshAuto,2000);setInterval(refreshSim,2000);setInterval(()=>{if(!document.hidden&&!$('statsBox').closest('.bottom-page').hidden)refreshStats();},5000);
    setInterval(()=>{if(!document.hidden)refreshHeaderStats();},20000);
    setInterval(drawRoiOverlay,1000);
  }catch(e){console.error('初始化失败',e);document.body.insertAdjacentHTML('afterbegin',`<div class="fatal-error">初始化失败：${esc(e.message)}</div>`);}
})();
