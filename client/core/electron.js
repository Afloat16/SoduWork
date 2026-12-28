/*
 * Electron passthrough and overlay integration. Throttle high-frequency hit-testing with
 * animation frames, cached geometry, and state deduplication.
 */
const IS_ELECTRON=typeof window.soduWorkAPI!=='undefined';
/*
 * Confirm native shape support with the main process; API presence alone is insufficient
 * on macOS. Until confirmation, the main-process input guard rechecks passthrough requests
 * against cursor position.
 */
let HAS_NATIVE_SHAPE=IS_ELECTRON&&typeof window.soduWorkAPI.setOverlayShape==='function';
let _overlayDisplays=[];
let _lastOverlayDisplayRevision=-1;
function _validOverlayRect(rect){
  return rect&&[rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)&&rect.width>0&&rect.height>0;
}
function _overlayWorkArea(bounds,area){
  if(_validOverlayRect(area)){
    const x=Math.max(bounds.x,area.x),y=Math.max(bounds.y,area.y);
    const right=Math.min(bounds.x+bounds.width,area.x+area.width);
    const bottom=Math.min(bounds.y+bounds.height,area.y+area.height);
    if(right>x&&bottom>y)return {x,y,width:right-x,height:bottom-y};
  }
  return {x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height};
}
function rememberOverlayDisplays(info){
  if(!Array.isArray(info?.displays))return;
  const versioned=Number.isSafeInteger(info.displayRevision)&&info.displayRevision>=0;
  if(info.displayRevision!==undefined&&!versioned)return;
  // A metadata event may arrive before an older initial/resize query resolves.
  // Once versioned native data arrives, an unversioned snapshot cannot replace it.
  if(_lastOverlayDisplayRevision>=0&&(!versioned||info.displayRevision<_lastOverlayDisplayRevision))return;
  if(versioned)_lastOverlayDisplayRevision=info.displayRevision;
  _overlayDisplays=info.displays.filter(_validOverlayRect).map(r=>({
    x:r.x,y:r.y,width:r.width,height:r.height,
    id:typeof r.id==='string'||Number.isFinite(r.id)?r.id:null,primary:r.primary===true,
    workArea:_overlayWorkArea(r,r.workArea),
    scaleX:Number.isFinite(r.scaleX)&&r.scaleX>0?r.scaleX:1,
    scaleY:Number.isFinite(r.scaleY)&&r.scaleY>0?r.scaleY:1,
  }));
  let primary=_overlayDisplays.findIndex(r=>r.primary);
  if(primary<0)primary=_overlayDisplays.findIndex(r=>r.x<=0&&r.y<=0&&r.x+r.width>0&&r.y+r.height>0);
  if(primary<0)primary=0;
  _overlayDisplays.forEach((r,index)=>{r.primary=index===primary;});
  window.dispatchEvent(new CustomEvent('overlay-displays-changed'));
}
function hasOverlayDisplayInfo(){return _overlayDisplays.length>0;}
function _copyOverlayDisplay(display){return {...display,workArea:{...display.workArea}};}
function getOverlayDisplayById(id){
  if(id==null)return null;
  const display=_overlayDisplays.find(r=>r.id!=null&&String(r.id)===String(id));
  return display?_copyOverlayDisplay(display):null;
}
/* Work areas share the overlay coordinate system; the dock keeps its bounds-based clamp below. */
function getOverlayDisplay(x,y,width,height,preferPrimary=false){
  if(!_overlayDisplays.length){
    const area={x:0,y:0,width:Math.max(1,Number.isFinite(window.innerWidth)?window.innerWidth:1),
      height:Math.max(1,Number.isFinite(window.innerHeight)?window.innerHeight:1)};
    return {...area,id:null,primary:true,workArea:{...area},scaleX:1,scaleY:1};
  }
  if(preferPrimary)return _copyOverlayDisplay(_overlayDisplays.find(r=>r.primary)||_overlayDisplays[0]);
  x=Number.isFinite(x)?x:0;y=Number.isFinite(y)?y:0;
  width=Number.isFinite(width)?Math.max(0,width):0;height=Number.isFinite(height)?Math.max(0,height):0;
  let best=null,overlap=-1,distance=Infinity;
  for(const r of _overlayDisplays){
    const area=Math.max(0,Math.min(x+width,r.x+r.width)-Math.max(x,r.x))*
      Math.max(0,Math.min(y+height,r.y+r.height)-Math.max(y,r.y));
    const dx=Math.max(r.x-x-width,x-r.x-r.width,0),dy=Math.max(r.y-y-height,y-r.y-r.height,0);
    const nextDistance=dx*dx+dy*dy;
    if(area>overlap||(area===overlap&&(nextDistance<distance||
        (nextDistance===distance&&r.primary&&!best?.primary)))){
      best=r;overlap=area;distance=nextDistance;
    }
  }
  return _copyOverlayDisplay(best);
}
function getOverlayWorkArea(x,y,width,height,preferPrimary=false){
  return getOverlayDisplay(x,y,width,height,preferPrimary).workArea;
}
/* A native window can temporarily cover less than the requested desktop union.
   Keep its physical display metadata intact and expose a paint-only visible choice. */
function getOverlayVisibleDisplay(x,y,width,height,preferPrimary=false){
  const vw=window.innerWidth,vh=window.innerHeight;
  if(!Number.isFinite(vw)||!Number.isFinite(vh)||vw<=0||vh<=0)return null;
  x=Number.isFinite(x)?x:0;y=Number.isFinite(y)?y:0;
  width=Number.isFinite(width)?Math.max(0,width):0;height=Number.isFinite(height)?Math.max(0,height):0;
  const displays=_overlayDisplays.length?_overlayDisplays:[getOverlayDisplay(0,0,width,height)];
  let best=null,distance=Infinity;
  for(const display of displays){
    const source=display.workArea;
    const left=Math.max(0,source.x),top=Math.max(0,source.y);
    const right=Math.min(vw,source.x+source.width),bottom=Math.min(vh,source.y+source.height);
    if(right<=left||bottom<=top||right-left<width||bottom-top<height)continue;
    const area={x:left,y:top,width:right-left,height:bottom-top};
    const nx=Math.max(left,Math.min(x,right-width)),ny=Math.max(top,Math.min(y,bottom-height));
    const nextDistance=(nx-x)**2+(ny-y)**2;
    if(preferPrimary&&display.primary)return {..._copyOverlayDisplay(display),workArea:area};
    if(nextDistance<distance||(nextDistance===distance&&display.primary&&!best?.primary)){
      best={..._copyOverlayDisplay(display),workArea:area};distance=nextDistance;
    }
  }
  return best;
}
/* Keep restored/released widgets on a real monitor, not a gap in the virtual
   desktop. During a gesture the pointer may still cross a display boundary. */
function clampOverlayPosition(x,y,width,height){
  let best={x,y},distance=Infinity;
  for(const r of _overlayDisplays){
    const nx=Math.max(r.x,Math.min(x,r.x+Math.max(0,r.width-width)));
    const ny=Math.max(r.y,Math.min(y,r.y+Math.max(0,r.height-height)));
    const d=(nx-x)**2+(ny-y)**2;
    if(d<distance){best={x:nx,y:ny};distance=d;}
  }
  return best;
}
if(IS_ELECTRON&&typeof window.soduWorkAPI.onOverlayDisplaysChanged==='function'){
  window.soduWorkAPI.onOverlayDisplaysChanged(rememberOverlayDisplays);
}
if(HAS_NATIVE_SHAPE&&typeof window.soduWorkAPI.getOverlayShape==='function'){
  window.soduWorkAPI.getOverlayShape().then(info=>{
    rememberOverlayDisplays(info);
    if(info&&typeof info.supported==='boolean')HAS_NATIVE_SHAPE=info.supported;
    // A reload can report geometry before preload learns the current revision.
    // Resend after that query, even when the DOM and its geometry are unchanged.
    if(info&&info.awaitingShape&&typeof window.requestOverlayShapeSync==='function')window.requestOverlayShapeSync(0,true);
  }).catch(()=>{});
}
let overlayDepth=0;
let _interactiveCache=null,_interactiveCacheDirty=true;
let _shapeFrame=null,_shapeTimer=null,_shapeTrackUntil=0,_lastShapeKey=null,_lastShapeRects=[];
let _shapeEnvelopes=new WeakMap();

/* Panels can yield stacking when no visible companion needs the native window pinned. */
/* Independent workspace windows manage their own native stacking; only overlay panels belong in this selector. */
const _TOP_DROPPERS='.task-area.show,.panel.show,.task-list-panel.show';
let _lastTopmost=null,_topSyncTimer=null;
let _lastPetEnabled;
function syncCompanionLayer(){
  if(!IS_ELECTRON || !window.soduWorkAPI?.setCompanionLayer || typeof cfg==='undefined' || !document.getElementById('pet'))return;
  const enabled=cfg.petVisible===true;
  if(_lastPetEnabled===enabled)return;
  _lastPetEnabled=enabled;
  window.soduWorkAPI.setCompanionLayer(enabled);
}
function _syncTopmost(){
  if(!IS_ELECTRON||!window.soduWorkAPI||!soduWorkAPI.setAlwaysOnTop)return;
  const anyOpen=!!document.querySelector(_TOP_DROPPERS);
  const want=!anyOpen;
  if(want!==_lastTopmost){_lastTopmost=want;soduWorkAPI.setAlwaysOnTop(want);}
}
const _markDirty=()=>{
  _interactiveCacheDirty=true;
  _queueOverlayShape(500);
  if(_topSyncTimer)return;
  _topSyncTimer=setTimeout(()=>{_topSyncTimer=null;_syncTopmost();},60);
};
/*
 * Observe direct body child changes and visibility changes on interactive containers
 * only. Coalesce callbacks through animation frames; style observation tracks dragging
 * without observing the entire subtree.
 */
var _mo=new MutationObserver(function(muts){
  // Dragging changes coordinates, not the selector list or panel stacking.
  // Keep checking tile bounds, but do not restart 500ms of tracking on every move.
  if(_capturedOverlayDrag() && muts.every(m=>m.type==='attributes' && m.attributeName==='style' &&
      (m.target.id==='pet' || m.target.id==='edgeDock'))){
    _queueOverlayShape(0);
    return;
  }
  _markDirty();
  for(var i=0;i<muts.length;i++){ if(muts[i].type==='childList'){ _observeInteractive(); break; } }
});
var _shapeRO=typeof ResizeObserver==='function'?new ResizeObserver(function(){_queueOverlayShape(200)}):null;
var _observedInteractive=new Set();
function _observeInteractive(){
  var next=new Set();
  var sels=['#pet','#petUnreadBadge','#petActionBadge','.img-viewer','.ring-btn','.panel',
            '.dock-more','.edge-dock','.edge-dock .ed-grip','.edge-dock .ed-view',
            '.ctx-menu','.pet-bubble','.desk-toast'];
  for(var i=0;i<sels.length;i++){
    var els=document.querySelectorAll(sels[i]);
    for(var j=0;j<els.length;j++){
      next.add(els[j]);
    }
  }
  // Both observers retain their targets. Replaced panels must leave the target
  // set, otherwise opening overlays keeps their detached DOM alive indefinitely.
  if(next.size===_observedInteractive.size&&[...next].every(el=>_observedInteractive.has(el)))return;
  _mo.disconnect();
  _mo.observe(document.body,{childList:true});
  _observedInteractive.forEach(el=>{if(!next.has(el)&&_shapeRO)_shapeRO.unobserve(el)});
  next.forEach(el=>{
    _mo.observe(el,{attributes:true,childList:el.id==='edgeDock',attributeFilter:['class','style','hidden']});
    if(_shapeRO&&!_observedInteractive.has(el))_shapeRO.observe(el);
  });
  _observedInteractive=next;
}
function _initMO(){
  if(!document.body){document.addEventListener('DOMContentLoaded',_initMO);return;}
  _mo.observe(document.body,{childList:true});
  _observeInteractive();
  _queueOverlayShape(700);
}
_initMO();

const interactiveEls=()=>{
  if(!_interactiveCacheDirty&&_interactiveCache)return _interactiveCache;
  const pet=document.getElementById('pet');
  // Badges can sit outside the silhouette. The drag tile already paints them.
  const badges=pet && !_dragMode ? _petBadges() : [];
  _interactiveCache=[
    pet,
    ...badges,
    document.querySelector('.img-viewer.show'),   /* The image overlay needs a full-screen interactive region for close and open actions. */
    /* Register the overflow menu separately because it extends outside the dock. */
    document.querySelector('.dock-more.show'),
    // Closed ring buttons keep non-zero bounds while their parent is transparent.
    // They must not reserve native hit regions over another window's editor.
    ...document.querySelectorAll('.pet.ring-open .ring-btn'),
    document.querySelector('.panel.show'),
    document.querySelector('.ctx-menu.show'),
    /* Non-undoable feedback bubbles are intentionally pointer-transparent. */
    document.querySelector('.pet-bubble.show.undoable'),
    document.querySelector('.desk-toast.show.actionable'),
    document.querySelector('.edge-dock.show')
    /*
     * Register every interactive surface hosted in this transparent overlay. Separate native
     * windows do not participate in its passthrough hit-testing.
     */
  ].filter(Boolean);
  _interactiveCacheDirty=false;
  return _interactiveCache;
};
/*
 * Expand hit regions slightly to disable passthrough before fast pointer movement reaches
 * a small control; IPC latency can otherwise lose the initial press.
 */
const HIT_PAD=6;









const DRAG_TILE_PAD=140;    /* Padding on each side of the element inside its tile. */
const DRAG_TILE_SLACK=40;   /* Retile when the remaining edge clearance reaches this value (travel per tile: PAD-SLACK = 100px). */
var _dragMode=false,_dragTiles=null;
const _overlayPointerCancels=new Set();
function _capturedOverlayDrag(){
  return _dragMode && _overlayPointerCancels.size>0 && typeof window.soduWorkAPI?.setOverlayDragging==='function';
}
/* Capture the pressed element before the first move. Document listeners alone
   lose fast moves outside a shaped native region. Keeping the original target
   also preserves ordinary dock/ring button clicks. */
function captureOverlayPointer(event,onLost){
  const target=event.target;
  if(!target||typeof target.setPointerCapture!=='function')return ()=>{};
  try{target.setPointerCapture(event.pointerId);}catch(_){return ()=>{};}
  const report=flag=>{if(IS_ELECTRON&&soduWorkAPI.setOverlayDragging)soduWorkAPI.setOverlayDragging(flag);};
  let active=true,nativeBlur=false;
  const release=()=>{
    if(!active)return;
    active=false;
    const restore=!nativeBlur && _capturedOverlayDrag() && _overlayPointerCancels.size===1;
    _overlayPointerCancels.delete(cancel);
    target.removeEventListener('lostpointercapture',lost);
    try{target.releasePointerCapture(event.pointerId);}catch(_){}
    // Return precise targets before the native guard resumes hit testing.
    // A geometry blur has its own revision acknowledgement after all owners cancel.
    if(restore)window.endOverlayDrag(true);
    else report(false);
  };
  const cancel=(fromBlur=false)=>{
    if(!active)return;
    nativeBlur=fromBlur;
    try{if(typeof onLost==='function')onLost();}finally{release();}
  };
  const lost=e=>{if(e.pointerId===event.pointerId)cancel();};
  target.addEventListener('lostpointercapture',lost);
  _overlayPointerCancels.add(cancel);
  report(true);
  return release;
}
if(IS_ELECTRON&&typeof soduWorkAPI.onOverlayWindowBlur==='function')soduWorkAPI.onOverlayWindowBlur(()=>{
  // Native geometry can revoke dragging while this window never owned focus.
  // Cancel both gesture owners before later consumers acknowledge the revision.
  for(const cancel of [..._overlayPointerCancels]){
    try{cancel(true);}catch(_){/* One failing owner must not retain another capture. */}
  }
  if(_dragMode&&typeof window.endOverlayDrag==='function')window.endOverlayDrag();
  // This can be the first consumer of a blur retained before DOM readiness.
  // Always acknowledge it even when later widget consumers have not bound yet.
  _lastShapeKey=null;_interactiveCacheDirty=true;
  _queueOverlayShape(0);
});
function _dragTile(el,r){
  var t=_dragTiles&&_dragTiles.get(el);
  if(t&&r.x>=t.x+DRAG_TILE_SLACK&&r.y>=t.y+DRAG_TILE_SLACK&&
     r.x+r.width<=t.x+t.width-DRAG_TILE_SLACK&&r.y+r.height<=t.y+t.height-DRAG_TILE_SLACK)return t;
  t={x:r.x-DRAG_TILE_PAD,y:r.y-DRAG_TILE_PAD,
     width:r.width+DRAG_TILE_PAD*2,height:r.height+DRAG_TILE_PAD*2};
  if(_dragTiles)_dragTiles.set(el,t);
  return t;
}
function _shapeRect(el){
  const r=el.getBoundingClientRect();
  if(!r.width&&!r.height)return null;
  const pad=(el.id==='pet'&&el.classList.contains('ring-open'))?90:HIT_PAD;
  const left=Math.floor(r.left-pad),top=Math.floor(r.top-pad);
  const right=Math.ceil(r.right+pad),bottom=Math.ceil(r.bottom+pad);
  if(right<=left||bottom<=top)return null;
  return {x:left,y:top,width:right-left,height:bottom-top};
}
/* CSS scale/spring transitions change rounded bounds nearly every frame. Hold
   a small local envelope during that transition instead of calling native
   SetWindowRgn for each pixel; settle back to exact bounds when motion ends. */
function _shapeEnvelope(el,r,settled){
  const previous=_shapeEnvelopes.get(el);
  if(settled||!previous){_shapeEnvelopes.set(el,r);return r;}
  if(r.x>=previous.x&&r.y>=previous.y&&r.x+r.width<=previous.x+previous.width&&
     r.y+r.height<=previous.y+previous.height)return previous;
  const pad=12;
  const next={x:r.x-pad,y:r.y-pad,width:r.width+pad*2,height:r.height+pad*2};
  _shapeEnvelopes.set(el,next);
  return next;
}
function _petBadges(){
  return [document.getElementById('petUnreadBadge'),document.getElementById('petActionBadge')]
    .filter(badge=>badge&&!badge.hidden);
}
/* Exact visible pet and rail controls may win over a work window. Keep the
   legacy helper/IPC name; painting envelopes, rail gaps and feedback are not targets. */
function _petPriorityRects(){
  const pet=document.getElementById('pet');
  const exact=el=>{
    if(typeof getComputedStyle==='function'){
      for(let node=el;node;node=node.parentElement){
        const style=getComputedStyle(node);
        if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||
           parseFloat(style.opacity)<=0||(node===el&&style.pointerEvents==='none'))return null;
      }
    }
    const r=el.getBoundingClientRect();
    if(![r.left,r.top,r.width,r.height].every(Number.isFinite)||r.width<=0||r.height<=0)return null;
    return {x:r.left,y:r.top,width:r.width,height:r.height};
  };
  const body=pet&&exact(pet);
  const bodyRects=body && globalThis.CompanionHost?.hitRects(body);
  const targets=body?[...(bodyRects||[body]),...Array.from(document.querySelectorAll('#pet.ring-open .ring-btn'),exact).filter(Boolean)]:[];
  if(body)targets.unshift(..._petBadges().map(exact).filter(Boolean));
  const menu=document.querySelector('.ctx-menu.show.companion-context');
  const menuRect=menu && exact(menu);
  if(menuRect)targets.unshift(menuRect);
  targets.push(...Array.from(document.querySelectorAll('.edge-dock.show .ed-grip,.edge-dock.show .ed-view'),exact).filter(Boolean));
  return targets;
}
// The open ring needs its existing hover bridge between the character and
// buttons. Only the character silhouette and visible controls get priority.
function _companionInputRects(el,rect){
  // The main process intersects priority targets with these input regions.
  // Retain the button itself, never its padded painting envelope.
  if(el.id==='petUnreadBadge'||el.id==='petActionBadge'){
    if(el.hidden)return [];
    const {left:x,top:y,width,height}=rect || el.getBoundingClientRect();
    return [{x,y,width,height}];
  }
  if (_dragMode || el.id !== 'pet') return null;
  // The legacy ring may be disabled even though hovering scales the pet.
  if (el.classList.contains('ring-open') && document.getElementById('petRing')?.getClientRects().length) return null;
  return globalThis.CompanionHost?.hitRects(rect || el.getBoundingClientRect());
}
function _syncOverlayShape(settled){
  if(!IS_ELECTRON||!window.soduWorkAPI||!soduWorkAPI.setOverlayShape)return;
  syncCompanionLayer();
  const els=interactiveEls(),rects=[],visualRects=[],keyboardRects=[];
  for(let i=0;i<els.length;i++){
    const r=_shapeRect(els[i]);
    if(!r)continue;
    // Only transient panels and menus need a key window on macOS. Never
    // expand their keyboard area to the painting tile used during a drag.
    if(els[i].matches?.('.img-viewer,.dock-more,.panel,.ctx-menu'))keyboardRects.push(r);
    const visual=_dragMode?_dragTile(els[i],r):_shapeEnvelope(els[i],r,settled);
    visualRects.push(visual);
    const bands=_companionInputRects(els[i]);
    if(bands)rects.push(...bands);
    else rects.push(visual);
  }
  // Ordinary feedback bubbles stay visible without becoming mouse targets. They
  // can outlive the pet or dock, so native visibility cannot use hit regions alone.
  for(const bubble of document.querySelectorAll('.pet-bubble.show,.desk-toast.show')){
    if(els.includes(bubble))continue;
    const r=_shapeRect(bubble);
    if(r)visualRects.push(_shapeEnvelope(bubble,r,settled));
  }
  const shapeKey=items=>items.map(r=>r.x+','+r.y+','+r.width+','+r.height).join('|');
  // While native capture owns input, only a changed tile or another visible
  // surface needs a report. Otherwise even a one-pixel move changes every band.
  const captured=_capturedOverlayDrag();
  const regions=shapeKey(rects)+';'+shapeKey(visualRects)+';'+shapeKey(keyboardRects);
  if(captured && regions===_lastShapeKey)return;
  const petPriorityRects=_petPriorityRects();
  const key=captured?regions:regions+';'+shapeKey(petPriorityRects);
  if(key===_lastShapeKey)return;
  _lastShapeKey=key;
  _lastShapeRects=rects;
  soduWorkAPI.setOverlayShape(rects,visualRects,petPriorityRects,keyboardRects);
}
// Let the dock yield to the workspace without changing its saved visibility.
if(IS_ELECTRON && window.soduWorkAPI?.onDockSuppression){
  window.soduWorkAPI.onDockSuppression(dock=>{
    document.documentElement.toggleAttribute('data-dock-covered',dock);
    if(dock && typeof closeDockMore==='function')closeDockMore();
    _interactiveCacheDirty=true;
    _syncOverlayShape(true);
  });
}
/* Pet and dock drag implementations explicitly share this start and stop notification. */
if(typeof window!=='undefined')window.beginOverlayDrag=function(){
  if(_dragMode)return;
  _dragMode=true;
  _shapeEnvelopes=new WeakMap();
  _dragTiles=typeof Map==='function'?new Map():null;
  _lastShapeKey=null;                      /* Create the drag region immediately before movement begins. */
  _interactiveCacheDirty=true;
  _queueOverlayShape(0);
  /* Keep the main-process input guard from cutting input while the drag crosses work windows or display edges. */
  if(IS_ELECTRON&&window.soduWorkAPI&&soduWorkAPI.setOverlayDragging)soduWorkAPI.setOverlayDragging(true);
};
if(typeof window!=='undefined')window.endOverlayDrag=function(syncBeforeRelease=false){
  if(!_dragMode)return;
  _dragMode=false;
  _shapeEnvelopes=new WeakMap();
  _dragTiles=null;
  _lastShapeKey=null;                      /* Force a fresh region calculation on release despite cached keys. */
  _interactiveCacheDirty=true;
  _queueOverlayShape(200);
  try{
    if(syncBeforeRelease)_syncOverlayShape(true);
  }finally{
    if(IS_ELECTRON&&window.soduWorkAPI&&soduWorkAPI.setOverlayDragging)soduWorkAPI.setOverlayDragging(false);
  }
};
function _queueOverlayShape(trackMs){
  if(!IS_ELECTRON||!window.soduWorkAPI||!soduWorkAPI.setOverlayShape)return;
  _shapeTrackUntil=Math.max(_shapeTrackUntil,Date.now()+Math.max(0,Number(trackMs)||0));
  if(_shapeFrame!==null||_shapeTimer!==null)return;
  const schedule=()=>{
    let pending=true;
    const tick=()=>{
      if(!pending)return;
      pending=false;
      if(_shapeFrame!==null)cancelAnimationFrame(_shapeFrame);
      if(_shapeTimer!==null)clearTimeout(_shapeTimer);
      _shapeFrame=null;_shapeTimer=null;
      const tracking=Date.now()<_shapeTrackUntil;
      _syncOverlayShape(!tracking);
      if(tracking)schedule();
    };
    _shapeFrame=requestAnimationFrame(tick);
    // A hidden native window may stop animation frames after reload even with
    // background throttling disabled. Geometry must still wake it when needed.
    _shapeTimer=setTimeout(tick,100);
  };
  schedule();
}
/* Expose explicit refresh for dragging and dynamic positioning; observers handle ordinary class, style, and size changes. */
if(typeof window!=='undefined')window.requestOverlayShapeSync=(trackMs,force)=>{
  /*
   * Allow forced reporting to acknowledge blur, even when DOM geometry
   * and its deduplication key are unchanged.
   */
  if(force)_lastShapeKey=null;
  _interactiveCacheDirty=true;
  _queueOverlayShape(trackMs==null?120:trackMs);
};
if(typeof window!=='undefined')window.addEventListener('resize',()=>{
  _interactiveCacheDirty=true;
  _queueOverlayShape(700);
  if(IS_ELECTRON&&soduWorkAPI.getOverlayShape)soduWorkAPI.getOverlayShape().then(rememberOverlayDisplays).catch(()=>{});
});
function isPointInteractive(x,y){
  const els=interactiveEls();
  for(let i=0;i<els.length;i++){
    const el=els[i],r=el.getBoundingClientRect();
    if(!r.width&&!r.height)continue;              /* Ignore hidden zero-size boxes to avoid marking the viewport origin interactive. */
    const bands=_companionInputRects(el,r);
    if(bands){
      if(bands.some(b=>x>=b.x && x<=b.x+b.width && y>=b.y && y<=b.y+b.height))return true;
      continue;
    }
    /*
     * Expand the open pet ring's hit region by 90px to cover gaps between the pet and its
     * actions.
     */
    const pad=(el.id==='pet'&&el.classList.contains('ring-open'))?90:HIT_PAD;
    if(x>=r.left-pad&&x<=r.right+pad&&y>=r.top-pad&&y<=r.bottom+pad)return true;
  }
  return false;
}
let _currentPassthrough=null,_pendingFrame=null;
function updatePassthrough(x,y){
  /*
   * Native shape mode passes clicks outside the region through the OS. Keep mouse events
   * enabled inside it so visible pet controls remain clickable.
   */
  if(HAS_NATIVE_SHAPE){
    if(_currentPassthrough!==false){_currentPassthrough=false;window.soduWorkAPI.setIgnoreMouseEvents(false)}
    return;
  }
  if(overlayDepth>0){
    if(_currentPassthrough!==false){_currentPassthrough=false;window.soduWorkAPI.setIgnoreMouseEvents(false)}
  }else{
    const interactive=isPointInteractive(x,y);
    const wantPassthrough=!interactive;
    if(_currentPassthrough!==wantPassthrough){_currentPassthrough=wantPassthrough;window.soduWorkAPI.setIgnoreMouseEvents(wantPassthrough,{forward:true})}
  }
}
/* Retain the last pointer position to reevaluate hit-testing when overlays close. */
let _lastX=-1,_lastY=-1;
if(IS_ELECTRON){
  document.addEventListener('mousemove',e=>{
    const x=e.clientX,y=e.clientY;
    _lastX=x;_lastY=y;
    /*
     * Enable interaction immediately to avoid losing a click behind the window. Defer only the
     * transition back to passthrough.
     */
    if(!_currentPassthrough||isPointInteractive(x,y)){updatePassthrough(x,y);return;}
    if(_pendingFrame)return;
    _pendingFrame=requestAnimationFrame(()=>{_pendingFrame=null;updatePassthrough(x,y)});
  });
  window._expandOverlay=()=>{overlayDepth++;if(overlayDepth===1&&_currentPassthrough!==false){_currentPassthrough=false;window.soduWorkAPI.setIgnoreMouseEvents(false)}};




  window._shrinkOverlay=()=>{
    overlayDepth=Math.max(0,overlayDepth-1);
    if(overlayDepth!==0)return;
    if(HAS_NATIVE_SHAPE){
      if(_currentPassthrough!==false){_currentPassthrough=false;window.soduWorkAPI.setIgnoreMouseEvents(false)}
      return;
    }
    if(_lastX<0){                       /* Use the fallback behavior before any pointer position is known. */
      if(_currentPassthrough!==true){_currentPassthrough=true;window.soduWorkAPI.setIgnoreMouseEvents(true,{forward:true})}
      return;
    }
    _currentPassthrough=null;           /* Clear cached geometry and reevaluate the current pointer position. */
    updatePassthrough(_lastX,_lastY);
  };
}
/*
 * Expose read-only hit-testing, overlay-depth, and cache diagnostics to distinguish
 * passthrough failures.
 */
if(typeof window!=='undefined')window.__ptState=()=>({
  nativeShape:HAS_NATIVE_SHAPE,overlayDepth,currentPassthrough:_currentPassthrough,lastX:_lastX,lastY:_lastY,
  interactive:_lastX>=0?isPointInteractive(_lastX,_lastY):null,
  els:interactiveEls().map(e=>e.id||String(e.className).split(' ')[0]),
  shapeRects:_lastShapeRects
});
function expandForOverlay(){if(IS_ELECTRON&&window._expandOverlay)window._expandOverlay()}
function shrinkFromOverlay(){if(IS_ELECTRON&&window._shrinkOverlay)window._shrinkOverlay()}
