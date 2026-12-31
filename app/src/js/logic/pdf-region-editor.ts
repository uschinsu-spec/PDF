import * as pdfjs from 'pdfjs-dist';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import { canvasRectToPdfBounds, clampCanvasRect, normalizeRotationDegrees, parseExactDecimal, pointInRotatedRect, rasterRegionScaleFactor, rectsIntersect, roundToTwoDecimals, sortPageLayers, type PdfBounds } from './pdf-region-geometry';
import { estimateStampBoundaryField, matchRegionColors, sampleSurroundingBoundaryField, type RgbColor } from './pdf-region-color-match';
import '../utils/setup-pdf-worker.js';

type Box = { x:number;y:number;w:number;h:number };
type Stamp = {
 id:number;page:number;data:string;matchedData?:string;x:number;y:number;w:number;h:number;
 baseW:number;baseH:number;opacity:number;rotation:number;strength:number;
 kind:'vector'|'raster';sourcePage:number;sourceBounds:PdfBounds;
 sourceRotation:number;sourceBytes?:Uint8Array;applied?:boolean;order:number;
};
type ClipboardRegion = {
 data:string;w:number;h:number;sourcePage:number;source:Box;
 kind:'vector'|'raster';sourceBounds:PdfBounds;sourceRotation:number;
 sourceBytes?:Uint8Array;
};
type Cover = {page:number;box:Box;color?:RgbColor;order:number};
const el = (id:string) => document.getElementById(id)!;
const canvas=el('canvas') as HTMLCanvasElement;
const ctx=canvas.getContext('2d')!;
const ZOOM_MIN=0.25,ZOOM_MAX=4;
let zoom=1;
function applyZoom(){canvas.style.width=(canvas.width*zoom)+'px';canvas.style.height=(canvas.height*zoom)+'px';el('zoom-label').textContent=Math.round(zoom*100)+'%';(el('zoom-out') as HTMLButtonElement).disabled=zoom<=ZOOM_MIN;(el('zoom-in') as HTMLButtonElement).disabled=zoom>=ZOOM_MAX}
function setZoom(next:number){zoom=Math.max(ZOOM_MIN,Math.min(ZOOM_MAX,Math.round(next*100)/100));applyZoom()}

let raw:Uint8Array|null=null;
let pdf:pdfjs.PDFDocumentProxy|null=null;
let page=0, selecting=false, dragging=false, brushMode=false, brushing=false, start={x:0,y:0}, selection:Box|null=null;
let brushHoverId:number|null=null;
let viewportTransform: readonly number[] | null = null;
let viewportRotation = 0;
let clip:ClipboardRegion|null=null;
let stamps:Stamp[]=[], covers:Cover[]=[], active:number|null=null, serial=0;
let base:HTMLCanvasElement|null=null;
const images=new Map<string,HTMLImageElement>();
const strengthened=new Map<string,string>();
const stampSourceData=(s:Stamp)=>s.matchedData??s.data;
const stampUsesRaster=(s:Stamp)=>s.kind==='raster'||Boolean(s.matchedData);
const coverFillStyle=(c:Cover)=>c.color?`rgb(${c.color[0]},${c.color[1]},${c.color[2]})`:'#ffffff';
async function applyStrength(data:string,strength:number):Promise<string>{
 if(strength===100)return data;
 const key=strength+':'+data;
 const cached=strengthened.get(key);if(cached)return cached;
 const img=await loadImage(data);
 const off=document.createElement('canvas');off.width=img.naturalWidth;off.height=img.naturalHeight;
 const c=off.getContext('2d')!;c.drawImage(img,0,0);
 const pixels=c.getImageData(0,0,off.width,off.height);
 const factor=strength/100;
 for(let i=0;i<pixels.data.length;i+=4){
  // Keep light document backgrounds intact while darkening grey/text strokes.
  for(let j=0;j<3;j++){
   const channel=pixels.data[i+j];
   pixels.data[i+j]=Math.max(0,Math.min(255,255-(255-channel)*factor));
  }
 }
 c.putImageData(pixels,0,0);
 const result=off.toDataURL('image/png');strengthened.set(key,result);return result;
}

const undoStack:Array<{stamps:Stamp[];covers:Cover[];raw?:Uint8Array;page?:number}>=[]; 
const say=(message:string)=>{el('status').textContent=message};
const snapshot=(withPages=false)=>{undoStack.push({stamps:stamps.map(s=>({...s})),covers:covers.map(c=>({page:c.page,box:{...c.box},order:c.order,...(c.color?{color:[c.color[0],c.color[1],c.color[2]] as const}:{})})),...(withPages&&raw?{raw:raw.slice(),page}:{})});if(undoStack.length>50)undoStack.shift()};
const cursor=(e:PointerEvent)=>{const r=canvas.getBoundingClientRect();return {x:(e.clientX-r.left)*canvas.width/r.width,y:(e.clientY-r.top)*canvas.height/r.height}};
const norm=(a:{x:number;y:number},b:{x:number;y:number}):Box=>({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),w:Math.abs(a.x-b.x),h:Math.abs(a.y-b.y)});
const getActive=()=>stamps.find(s=>s.id===active&&!s.applied);
const findTopStampAt=(p:{x:number;y:number})=>[...stamps].reverse().find(s=>s.page===page&&!s.applied&&pointInRotatedRect(p,s,s.rotation));
const getPageLayers=(pageIndex:number)=>sortPageLayers(covers.filter(c=>c.page===pageIndex),stamps.filter(s=>s.page===pageIndex));
function updateSelectionActions(){
 const hasActive=Boolean(getActive());
 (el('apply') as HTMLButtonElement).disabled=!hasActive;
 (el('remove') as HTMLButtonElement).disabled=!hasActive;
}
function setBrushMode(next:boolean){
 brushMode=next;
 if(!next)brushHoverId=null;
 const btn=el('brush');
 btn.classList.toggle('active',next);
 btn.setAttribute('aria-pressed',String(next));
 canvas.classList.toggle('brush-mode',next);
}
async function loadImage(data:string){let img=images.get(data);if(img)return img;img=new Image();img.src=data;await img.decode();images.set(data,img);return img}
async function drawStampOnContext(targetCtx:CanvasRenderingContext2D,s:Stamp){
 const preview=stampUsesRaster(s)?await applyStrength(stampSourceData(s),s.strength):s.data;
 const img=await loadImage(preview);
 targetCtx.save();
 targetCtx.translate(s.x+s.w/2,s.y+s.h/2);
 targetCtx.rotate(s.rotation*Math.PI/180);
 targetCtx.globalAlpha=s.opacity;
 targetCtx.drawImage(img,-s.w/2,-s.h/2,s.w,s.h);
 targetCtx.restore();
}
async function draw(){
 if(!base)return;
 ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(base,0,0);
 for(const layer of getPageLayers(page)){
  if(layer.type==='cover'){
   const c=layer.item;
   ctx.fillStyle=coverFillStyle(c);ctx.fillRect(c.box.x,c.box.y,c.box.w,c.box.h);
  }else{
   const s=layer.item;
   await drawStampOnContext(ctx,s);
   if(!s.applied&&(s.id===active||(brushMode&&s.id===brushHoverId))){
    ctx.save();ctx.translate(s.x+s.w/2,s.y+s.h/2);ctx.rotate(s.rotation*Math.PI/180);ctx.strokeStyle=brushMode&&s.id===brushHoverId?'#0f766e':'#236bff';ctx.lineWidth=2;ctx.setLineDash([7,4]);ctx.strokeRect(-s.w/2,-s.h/2,s.w,s.h);ctx.restore();
   }
  }
 }
 if(selection){ctx.strokeStyle='#2563eb';ctx.lineWidth=2;ctx.setLineDash([7,4]);ctx.strokeRect(selection.x,selection.y,selection.w,selection.h);ctx.setLineDash([])}
}
async function renderUnderlyingPagePixels(excludeStampId?:number,excludeCover?:Cover):Promise<ImageData|null>{
 if(!base)return null;
 const off=document.createElement('canvas');
 off.width=base.width;off.height=base.height;
 const offCtx=off.getContext('2d');
 if(!offCtx)return null;
 offCtx.drawImage(base,0,0);
 for(const layer of getPageLayers(page)){
  if(excludeStampId!==undefined&&layer.type==='stamp'&&layer.item.id===excludeStampId)break;
  if(excludeCover&&layer.type==='cover'&&layer.item===excludeCover)break;
  if(layer.type==='cover'){
   const c=layer.item;
   offCtx.fillStyle=coverFillStyle(c);
   offCtx.fillRect(c.box.x,c.box.y,c.box.w,c.box.h);
  }else{
   await drawStampOnContext(offCtx,layer.item);
  }
 }
 return offCtx.getImageData(0,0,off.width,off.height);
}
async function matchStampColor(target:Stamp){
 if(!base||brushing)return;
 brushing=true;
 try{
  const pagePixels=await renderUnderlyingPagePixels(target.id);
  if(!pagePixels){say('Không thể lấy mẫu nền trang PDF.');return}
  const img=await loadImage(target.data);
  const off=document.createElement('canvas');
  off.width=img.naturalWidth;off.height=img.naturalHeight;
  const offCtx=off.getContext('2d');
  if(!offCtx){say('Không thể xử lý màu vùng dán.');return}
  offCtx.drawImage(img,0,0);
  const stampPixels=offCtx.getImageData(0,0,off.width,off.height);
  const srcField=estimateStampBoundaryField(stampPixels);
  const dstField=sampleSurroundingBoundaryField(
   pagePixels,
   {x:target.x,y:target.y,w:target.w,h:target.h,rotation:target.rotation},
   srcField.global
  );
  if(!dstField){say('Không đủ vùng nền xung quanh để làm đều màu.');return}
  const matchedPixels=matchRegionColors(stampPixels,dstField,srcField);
  const outputImage=offCtx.createImageData(off.width,off.height);
  outputImage.data.set(matchedPixels);
  offCtx.putImageData(outputImage,0,0);
  const matchedUrl=off.toDataURL('image/png');
  snapshot();
  target.matchedData=matchedUrl;
  active=target.id;
  selection=null;
  sync();
  await draw();
  say('Đã làm đều màu vùng dán khớp với màu nền và độ đậm xung quanh.');
 }catch(error){
  say('Không thể làm đều màu vùng dán: '+String(error));
 }finally{
  brushing=false;
 }
}
async function matchCoverColor(target:Cover){
 if(!base||brushing)return;
 brushing=true;
 try{
  const pagePixels=await renderUnderlyingPagePixels(undefined,target);
  if(!pagePixels){say('Không thể lấy mẫu nền trang PDF.');return}
  const dstField=sampleSurroundingBoundaryField(pagePixels,target.box,target.color??[255,255,255]);
  if(!dstField){say('Không đủ vùng nền xung quanh để làm đều màu.');return}
  snapshot();
  target.color=[
   Math.round(dstField.global[0]),
   Math.round(dstField.global[1]),
   Math.round(dstField.global[2]),
  ];
  await draw();
  say('Đã làm đều màu vùng cắt theo nền xung quanh.');
 }catch(error){
  say('Không thể làm đều màu vùng cắt: '+String(error));
 }finally{
  brushing=false;
 }
}
async function render(){
 if(!pdf||page<0)return;
 const pg=await pdf.getPage(page+1);const viewport=pg.getViewport({scale:1.5});
 viewportTransform=[...viewport.transform];viewportRotation=viewport.rotation;
 canvas.width=Math.round(viewport.width);canvas.height=Math.round(viewport.height);
 const off=document.createElement('canvas');off.width=canvas.width;off.height=canvas.height;
 await pg.render({canvas:off,canvasContext:off.getContext('2d')!,viewport}).promise;
 base=off;selection=null;active=null;brushHoverId=null;updateSelectionActions();applyZoom();el('page').textContent='Trang '+(page+1)+'/'+pdf.numPages;
 (el('prev') as HTMLButtonElement).disabled=page===0;(el('next') as HTMLButtonElement).disabled=page===pdf.numPages-1;await draw();
}
el('file').addEventListener('change',async()=>{const f=(el('file') as HTMLInputElement).files?.[0];if(!f)return;try{setBrushMode(false);raw=new Uint8Array(await f.arrayBuffer());pdf=await pdfjs.getDocument({data:raw.slice()}).promise;page=0;stamps=[];covers=[];clip=null;active=null;undoStack.length=0;await render();say('Đã mở '+f.name)}catch(e){say('Không thể đọc PDF: '+String(e))}});

type PageOp='blank'|'insert'|'delete';
let editingPages=false;
async function changePages(operation:PageOp, insertedFile?:File){
 if(!raw||!pdf||editingPages){say('Hãy mở một tài liệu PDF trước.');return}
 if(operation==='delete'&&pdf.numPages<=1){say('Không thể xóa trang cuối cùng.');return}
 setBrushMode(false);
 editingPages=true;
 try{
  const document=await PDFDocument.load(raw.slice());
  const at=page;
  let numberInserted=0;
  if(operation==='delete'){
   if(!window.confirm('Xóa trang '+(at+1)+' khỏi tài liệu?'))return;
   document.removePage(at);
  }else if(operation==='blank'){
   const {width,height}=document.getPage(at).getSize();
   document.insertPage(at+1,[width,height]);numberInserted=1;
  }else{
   if(!insertedFile)return;
   const extra=await PDFDocument.load(new Uint8Array(await insertedFile.arrayBuffer()));
   if(extra.getPageCount()===0)throw new Error('PDF chèn không có trang.');
   const indices=Array.from({length:extra.getPageCount()},(_,i)=>i);
   const additions=await document.copyPages(extra,indices);
   for(let i=0;i<additions.length;i++)document.insertPage(at+1+i,additions[i]);
   numberInserted=additions.length;
  }
  const nextBytes=new Uint8Array(await document.save());
  // Validate the resulting PDF before replacing the working document.
  const nextPdf=await pdfjs.getDocument({data:nextBytes.slice()}).promise;
  snapshot(true);
  raw=nextBytes;pdf=nextPdf;
  if(operation==='delete'){
   stamps=stamps.filter(s=>s.page!==at).map(s=>({...s,page:s.page>at?s.page-1:s.page}));
   covers=covers.filter(c=>c.page!==at).map(c=>({...c,page:c.page>at?c.page-1:c.page}));
   page=Math.min(at,pdf.numPages-1);
  }else{
   stamps=stamps.map(s=>({...s,page:s.page>at?s.page+numberInserted:s.page}));
   covers=covers.map(c=>({...c,page:c.page>at?c.page+numberInserted:c.page}));
   page=at+1;
  }
  await render();
  say(operation==='delete'?'Đã xóa trang.':operation==='blank'?'Đã chèn trang trắng.':'Đã chèn '+numberInserted+' trang từ PDF khác.');
 }catch(error){say('Không thể chỉnh sửa trang: '+String(error))}
 finally{editingPages=false}
}
el('delete-page').onclick=()=>void changePages('delete');
el('insert-blank').onclick=()=>void changePages('blank');
el('insert-pdf').onclick=()=>{if(!pdf){say('Hãy mở PDF trước.');return}(el('insert-file') as HTMLInputElement).click()};
el('insert-file').addEventListener('change',()=>{const input=el('insert-file') as HTMLInputElement;const file=input.files?.[0];input.value='';if(file)void changePages('insert',file)});

el('zoom-in').onclick=()=>setZoom(zoom+0.25);
el('zoom-out').onclick=()=>setZoom(zoom-0.25);
el('zoom-fit').onclick=()=>{const sheet=canvas.closest('.sheet') as HTMLElement|null;if(!sheet||!canvas.width)return;const available=Math.max(1,sheet.clientWidth-40);setZoom(Math.min(1,available/canvas.width))};
el('prev').onclick=()=>{if(page>0){page--;void render()}};
el('next').onclick=()=>{if(pdf&&page<pdf.numPages-1){page++;void render()}};
el('select').onclick=()=>{setBrushMode(false);active=null;selection=null;updateSelectionActions();void draw();say('Kéo chuột để chọn vùng')};
el('brush').onclick=()=>{
 if(!pdf){say('Hãy mở một tài liệu PDF trước.');return}
 const next=!brushMode;
 setBrushMode(next);
 if(next){
  selection=null;
  void draw();
  say('Chế độ cọ đều màu đang bật: bấm vào vùng dán để đồng bộ màu sắc với nền xung quanh (nhấn lại nút cọ hoặc Esc để tắt).');
 }else{
  void draw();
  say('Đã tắt chế độ cọ đều màu.');
 }
};
canvas.addEventListener('pointerdown',e=>{
 if(!pdf)return;
 const p=cursor(e);
 if(brushMode){
  const hit=findTopStampAt(p);
  if(hit){void matchStampColor(hit);return}
  const hitApplied=[...stamps].reverse().find(s=>s.page===page&&s.applied&&pointInRotatedRect(p,s,s.rotation));
  if(hitApplied){say('Vùng dán này đã được áp dụng cố định vào trang PDF.');return}
  const hitCover=[...covers].reverse().find(c=>c.page===page&&pointInRotatedRect(p,c.box,0));
  if(hitCover){void matchCoverColor(hitCover);return}
  say('Hãy bấm trực tiếp vào một vùng đã dán để làm đều màu.');
  return;
 }
 const hit=findTopStampAt(p);
 if(hit){active=hit.id;selection=null;dragging=true;start={x:p.x-hit.x,y:p.y-hit.y};snapshot();sync()}
 else{active=null;selecting=true;start=p;selection={x:p.x,y:p.y,w:0,h:0};updateSelectionActions()}
 canvas.setPointerCapture(e.pointerId);void draw();
});
canvas.addEventListener('pointermove',e=>{
 if(brushMode){
  if(!pdf)return;
  const hitId=findTopStampAt(cursor(e))?.id??null;
  if(hitId!==brushHoverId){brushHoverId=hitId;void draw()}
  return;
 }
 if(!selecting&&!dragging)return;
 const p=cursor(e);
 if(selecting)selection=norm(start,p);
 else{const s=getActive();if(s){s.x=p.x-start.x;s.y=p.y-start.y}}
 void draw();
});
canvas.addEventListener('pointerleave',()=>{if(brushHoverId!==null){brushHoverId=null;void draw()}});
canvas.addEventListener('pointerup',()=>{selecting=false;dragging=false;void draw()});
canvas.addEventListener('pointercancel',()=>{selecting=false;dragging=false});
function region(){
 if(!selection||selection.w<3||selection.h<3){say('Chọn vùng hình chữ nhật trước.');return null}
 return clampCanvasRect(selection,canvas.width,canvas.height);
}
async function captureRasterRegion(sourcePage:pdfjs.PDFPageProxy,box:Box,sourcePageIndex:number):Promise<string|null>{
 const factor=rasterRegionScaleFactor(box);
 if(factor===null)return null;
 const viewport=sourcePage.getViewport({scale:1.5*factor});
 const left=Math.max(0,Math.floor(box.x*factor));
 const top=Math.max(0,Math.floor(box.y*factor));
 const right=Math.min(Math.ceil(viewport.width),Math.ceil((box.x+box.w)*factor));
 const bottom=Math.min(Math.ceil(viewport.height),Math.ceil((box.y+box.h)*factor));
 const width=Math.max(1,right-left),height=Math.max(1,bottom-top);
 const off=document.createElement('canvas');off.width=width;off.height=height;
 const offCtx=off.getContext('2d');if(!offCtx)throw new Error('Không thể tạo canvas sao chép vùng.');
 offCtx.fillStyle='#ffffff';offCtx.fillRect(0,0,width,height);
 await sourcePage.render({
  canvas:off,canvasContext:offCtx,viewport,
  transform:[1,0,0,1,-left,-top],
 }).promise;
 offCtx.save();
 offCtx.translate(-left,-top);offCtx.scale(factor,factor);
 for(const layer of getPageLayers(sourcePageIndex)){
  if(layer.type==='cover'){
   const c=layer.item;
   offCtx.fillStyle=coverFillStyle(c);offCtx.fillRect(c.box.x,c.box.y,c.box.w,c.box.h);
  }else{
   await drawStampOnContext(offCtx,layer.item);
  }
 }
 offCtx.restore();
 return off.toDataURL('image/png');
}

async function copy(cut:boolean){
 setBrushMode(false);
 const b=region();if(!b)return;
 if(!raw||!pdf||!viewportTransform){say('Không thể xác định tọa độ PDF của vùng chọn.');return}
 const sourceBounds=canvasRectToPdfBounds(b,viewportTransform);
 const sourcePage=await pdf.getPage(page+1);
 const annotations=await sourcePage.getAnnotations({intent:'display'});
 const hasAnnotation=annotations.some(annotation=>{
  const r=annotation.rect;
  if(!r||r.length<4)return false;
  const left=Math.min(r[0],r[2]),right=Math.max(r[0],r[2]);
  const bottom=Math.min(r[1],r[3]),top=Math.max(r[1],r[3]);
  return left<sourceBounds.right&&right>sourceBounds.left&&bottom<sourceBounds.top&&top>sourceBounds.bottom;
 });
 const hasOverlay=stamps.some(s=>{
  if(s.page!==page)return false;
  const rad=s.rotation*Math.PI/180;
  const halfW=(Math.abs(Math.cos(rad))*s.w+Math.abs(Math.sin(rad))*s.h)/2;
  const halfH=(Math.abs(Math.sin(rad))*s.w+Math.abs(Math.cos(rad))*s.h)/2;
  return rectsIntersect({x:s.x+s.w/2-halfW,y:s.y+s.h/2-halfH,w:2*halfW,h:2*halfH},b);
 })||covers.some(c=>c.page===page&&rectsIntersect(c.box,b));
 const kind: 'vector'|'raster' = hasAnnotation||hasOverlay?'raster':'vector';
 const keptSelection=selection,keptActive=active;
 selection=null;active=null;
 try{
  await draw();
  let previewData:string;
  try{previewData=await captureRasterRegion(sourcePage,b,page)??''}catch{previewData=''};
  if(!previewData){
   const off=document.createElement('canvas');off.width=Math.max(1,b.w);off.height=Math.max(1,b.h);
   off.getContext('2d')!.drawImage(canvas,b.x,b.y,b.w,b.h,0,0,off.width,off.height);
   previewData=off.toDataURL('image/png');
  }
  clip={data:previewData,w:b.w,h:b.h,sourcePage:page,source:{...b},kind,sourceBounds,sourceRotation:viewportRotation,...(kind==='vector'?{sourceBytes:raw}:{})};
 }finally{
  selection=keptSelection;active=keptActive;await draw();
 }
 if(cut){snapshot();covers.push({page,box:b,order:++serial});selection=null;await draw()}
 say(cut?'Đã cắt vùng (nội dung đã lưu vào clipboard).':kind==='vector'?'Đã sao chép vùng PDF dạng vector.':'Đã sao chép vùng có lớp phủ/annotation dưới dạng ảnh để giữ nguyên hiển thị.');
}
el('copy').onclick=()=>void copy(false);el('cut').onclick=()=>void copy(true);
el('paste').onclick=()=>{
 setBrushMode(false);
 if(!clip||!pdf){say('Chưa có vùng sao chép.');return}
 snapshot();const margin=12;const source=clip.source;const nearby=page===clip.sourcePage;
 const pasteX=nearby
  ? (source.x+source.w+margin+clip.w<=canvas.width
    ? source.x+source.w+margin
    : source.x-clip.w-margin>=0
     ? source.x-clip.w-margin
     : Math.min(Math.max(0,source.x+margin),Math.max(0,canvas.width-clip.w)))
  : Math.max(0,(canvas.width-clip.w)/2);
 const pasteY=nearby?Math.max(0,Math.min(source.y,canvas.height-clip.h)):Math.max(0,(canvas.height-clip.h)/2);
 const id=++serial;
 const s:Stamp={id,order:id,applied:false,page,data:clip.data,x:pasteX,y:pasteY,w:clip.w,h:clip.h,baseW:clip.w,baseH:clip.h,opacity:1,rotation:0,strength:100,kind:clip.kind,sourcePage:clip.sourcePage,sourceBounds:{...clip.sourceBounds},sourceRotation:clip.sourceRotation,...(clip.sourceBytes?{sourceBytes:clip.sourceBytes}:{})};
 stamps.push(s);active=s.id;selection=null;sync();void draw();say(clip.kind==='vector'?'Đã dán vùng PDF vector; nội dung gốc được giữ lại.':'Đã dán vùng; vùng này dùng ảnh dự phòng để giữ nguyên hiển thị.');
};
el('apply').onclick=()=>{
 setBrushMode(false);
 const s=getActive();
 if(!s){say('Hãy chọn một vùng dán trước khi áp dụng.');return}
 snapshot();
 s.applied=true;
 s.order=++serial;
 active=null;
 brushHoverId=null;
 updateSelectionActions();
 void draw();
 say('Đã áp dụng cố định vùng dán vào trang PDF (nhấn Ctrl+Z nếu muốn hoàn tác).');
};
el('remove').onclick=()=>{if(!getActive())return;snapshot();stamps=stamps.filter(s=>s.id!==active);active=null;updateSelectionActions();void draw()};
const exactSize=el('size-exact') as HTMLInputElement;
const exactRotation=el('rotation-exact') as HTMLInputElement;
function sync(){
 updateSelectionActions();
 const s=getActive();if(!s)return;
 (el('opacity') as HTMLInputElement).value=String(Math.round(s.opacity*100));
 (el('strength') as HTMLInputElement).disabled=!stampUsesRaster(s);
 (el('strength') as HTMLInputElement).value=String(s.strength);
 (el('size') as HTMLInputElement).value=roundToTwoDecimals(s.w/s.baseW*100).toFixed(2);
 (el('rotation') as HTMLInputElement).value=roundToTwoDecimals(s.rotation).toFixed(2);
 labels(true);
}
function labels(forceExact=false){
 el('ov').textContent=(el('opacity') as HTMLInputElement).value+'%';
 el('dv').textContent=(el('strength') as HTMLInputElement).value+'%';
 const percent=roundToTwoDecimals(Number((el('size') as HTMLInputElement).value)).toFixed(2);
 el('sv').textContent=percent+'%';
 if(forceExact||document.activeElement!==exactSize)exactSize.value=percent;
 const angle=roundToTwoDecimals(Number((el('rotation') as HTMLInputElement).value)).toFixed(2);
 el('rv').textContent=angle+'°';
 if(forceExact||document.activeElement!==exactRotation)exactRotation.value=angle;
}
for(const id of ['opacity','strength','size','rotation']){
 el(id).addEventListener('pointerdown',()=>{if(getActive())snapshot()});
 el(id).addEventListener('input',()=>{
  const s=getActive();if(!s)return;
  const v=Number((el(id) as HTMLInputElement).value);
  if(id==='opacity')s.opacity=v/100;
  if(id==='strength'&&stampUsesRaster(s))s.strength=v;
  if(id==='rotation')s.rotation=roundToTwoDecimals(v);
  if(id==='size'){const pct=roundToTwoDecimals(v);s.w=s.baseW*pct/100;s.h=s.baseH*pct/100}
  labels();void draw();
 });
}
function bindExactInput(
 input:HTMLInputElement,
 sliderId:'size'|'rotation',
 min:number,
 max:number,
 invalidMessage:string,
 apply:(s:Stamp,value:number)=>void
){
 let snapped=false;
 const slider=el(sliderId) as HTMLInputElement;
 input.addEventListener('focus',()=>{snapped=false});
 input.addEventListener('blur',()=>{snapped=false;labels(true)});
 input.addEventListener('input',()=>{
  const s=getActive();if(!s)return;
  const parsed=parseExactDecimal(input.value,min,max);
  if(parsed===null)return;
  if(!snapped){snapshot();snapped=true}
  apply(s,parsed);
  slider.value=parsed.toFixed(2);
  labels();
  void draw();
 });
 input.addEventListener('change',()=>{
  const s=getActive();
  if(!s){input.value=roundToTwoDecimals(Number(slider.value)).toFixed(2);snapped=false;return}
  const parsed=parseExactDecimal(input.value,min,max);
  if(parsed===null){say(invalidMessage);snapped=false;sync();return}
  if(!snapped){snapshot();snapped=true}
  apply(s,parsed);
  slider.value=parsed.toFixed(2);
  input.value=parsed.toFixed(2);
  snapped=false;
  labels(true);
  void draw();
 });
}
bindExactInput(exactSize,'size',10,400,'Nhập kích thước từ 10.00% đến 400.00%.',(s,percent)=>{
 s.w=s.baseW*percent/100;
 s.h=s.baseH*percent/100;
});
bindExactInput(exactRotation,'rotation',-180,180,'Nhập góc xoay từ -180.00° đến 180.00°.',(s,angle)=>{
 s.rotation=angle;
});
for(const [id,delta] of [['left',-90],['right',90]] as const)el(id).onclick=()=>{const s=getActive();if(!s)return;snapshot();s.rotation=normalizeRotationDegrees(s.rotation+delta);sync();void draw()};
el('undo').onclick=async()=>{const last=undoStack.pop();if(!last)return;stamps=last.stamps;covers=last.covers;active=null;brushHoverId=null;updateSelectionActions();if(last.raw){raw=last.raw;pdf=await pdfjs.getDocument({data:raw.slice()}).promise;page=Math.min(last.page??0,pdf.numPages-1);await render()}else await draw();say('Đã hoàn tác.')};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&brushMode){setBrushMode(false);void draw();say('Đã tắt chế độ cọ đều màu.');return}if(e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement)return;if((e.ctrlKey||e.metaKey)&&['c','x','v','z'].includes(e.key.toLowerCase())){e.preventDefault();({c:()=>void copy(false),x:()=>void copy(true),v:()=>el('paste').click(),z:()=>el('undo').click()} as Record<string,()=>void>)[e.key.toLowerCase()]()}else if(e.key==='Delete')el('remove').click()});
function rotatedOrigin(cx:number,cy:number,w:number,h:number,angle:number){
 const rad=angle*Math.PI/180,cos=Math.cos(rad),sin=Math.sin(rad);
 const xs=[0,w*cos,-h*sin,w*cos-h*sin],ys=[0,w*sin,h*cos,w*sin+h*cos];
 return{x:cx-(Math.min(...xs)+Math.max(...xs))/2,y:cy-(Math.min(...ys)+Math.max(...ys))/2};
}
el('save').onclick=async()=>{
 if(!raw||!pdf)return;
 try{
  say('Đang xuất PDF với nội dung vùng gốc...');
  const out=await PDFDocument.load(raw.slice());
  const sourceDocs=new Map<Uint8Array,PDFDocument>();
  let rasterFallbacks=0;
  let colorMatchedCount=0;
  for(let i=0;i<out.getPageCount();i++){
   const outputPage=out.getPage(i);
   const sourcePage=await pdf.getPage(i+1);
   const viewport=sourcePage.getViewport({scale:1.5});
   const transform=viewport.transform;
   for(const layer of getPageLayers(i)){
    if(layer.type==='cover'){
     const c=layer.item;
     const b=canvasRectToPdfBounds(c.box,transform);
     const [cr,cg,cb]=c.color??[255,255,255];
     outputPage.drawRectangle({x:b.left,y:b.bottom,width:b.right-b.left,height:b.top-b.bottom,color:rgb(cr/255,cg/255,cb/255)});
     continue;
    }
    const s=layer.item;
    const dest=canvasRectToPdfBounds({x:s.x,y:s.y,w:s.w,h:s.h},transform);
    const width=dest.right-dest.left,height=dest.top-dest.bottom;
    const cx=(dest.left+dest.right)/2,cy=(dest.bottom+dest.top)/2;
    let embedded=false;
    if(s.matchedData){
     colorMatchedCount++;
    }else if(s.kind==='raster'){
     rasterFallbacks++;
    }
    if(s.kind==='vector'&&s.sourceBytes&&!s.matchedData){
     try{
      let sourceDoc=sourceDocs.get(s.sourceBytes);
      if(!sourceDoc){sourceDoc=await PDFDocument.load(s.sourceBytes.slice());sourceDocs.set(s.sourceBytes,sourceDoc);}
      const source=sourceDoc.getPage(s.sourcePage);
      const form=await out.embedPage(source,{left:s.sourceBounds.left,right:s.sourceBounds.right,bottom:s.sourceBounds.bottom,top:s.sourceBounds.top});
      const pageRotation=((viewport.rotation%360)+360)%360;
      const sourceRotation=((s.sourceRotation%360)+360)%360;
      const rotationDelta=((pageRotation-sourceRotation)%360+360)%360;
      const swapDimensions=rotationDelta===90||rotationDelta===270;
      const drawW=swapDimensions?height:width,drawH=swapDimensions?width:height;
      const angle=rotationDelta-s.rotation;
      const origin=rotatedOrigin(cx,cy,drawW,drawH,angle);
      outputPage.drawPage(form,{x:origin.x,y:origin.y,width:drawW,height:drawH,rotate:degrees(angle),opacity:s.opacity});
      embedded=true;
     }catch{
      rasterFallbacks++;
     }
    }
    if(!embedded){
     const image=await out.embedPng(await applyStrength(stampSourceData(s),s.strength));
     const angle=(((viewport.rotation%360)+360)%360)-s.rotation;
     const origin=rotatedOrigin(cx,cy,width,height,angle);
     outputPage.drawImage(image,{x:origin.x,y:origin.y,width,height,rotate:degrees(angle),opacity:s.opacity});
    }
   }
  }
  const bytes=await out.save();
  const blob=new Blob([new Uint8Array(bytes)],{type:'application/pdf'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');a.href=url;a.download='pdf-da-chinh-sua.pdf';a.click();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
  if(rasterFallbacks&&colorMatchedCount){
   say(`Đã xuất PDF (${colorMatchedCount} vùng đã làm đều màu; ${rasterFallbacks} vùng dùng ảnh dự phòng).`);
  }else if(colorMatchedCount){
   say(`Đã xuất PDF (đã áp dụng làm đều màu cho ${colorMatchedCount} vùng dán).`);
  }else if(rasterFallbacks){
   say('Đã xuất PDF. '+rasterFallbacks+' vùng phải dùng ảnh dự phòng do cấu trúc PDF không thể nhúng vector.');
  }else{
   say('Đã xuất PDF; các vùng sao chép thông thường được giữ dưới dạng vector.');
  }
 }catch(e){say('Lỗi xuất PDF: '+String(e))}
};

