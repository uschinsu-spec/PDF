export type CanvasRect = { x:number; y:number; w:number; h:number };
export type PdfBounds = { left:number; right:number; bottom:number; top:number };
export type AffineTransform = readonly [number,number,number,number,number,number];

/** Clamp a dragged canvas rectangle using rounded edges, not rounded width/height. */
export function clampCanvasRect(rect:CanvasRect,width:number,height:number):CanvasRect|null {
  const left=Math.max(0,Math.min(width,Math.floor(rect.x)));
  const top=Math.max(0,Math.min(height,Math.floor(rect.y)));
  const right=Math.max(0,Math.min(width,Math.ceil(rect.x+rect.w)));
  const bottom=Math.max(0,Math.min(height,Math.ceil(rect.y+rect.h)));
  if(right-left<1||bottom-top<1)return null;
  return{x:left,y:top,w:right-left,h:bottom-top};
}

/** Convert a PDF.js viewport pixel rectangle back into PDF user-space points. */
export function canvasRectToPdfBounds(rect:CanvasRect,transform:readonly number[]):PdfBounds {
  if(transform.length!==6||!transform.every(Number.isFinite))throw new Error('Invalid PDF viewport transform');
  const [a,b,c,d,e,f]=transform as AffineTransform;
  const determinant=a*d-b*c;
  if(!Number.isFinite(determinant)||Math.abs(determinant)<1e-12)throw new Error('PDF viewport transform is not invertible');
  const point=(x:number,y:number)=>{
    const dx=x-e,dy=y-f;
    return{x:(d*dx-c*dy)/determinant,y:(-b*dx+a*dy)/determinant};
  };
  const points=[point(rect.x,rect.y),point(rect.x+rect.w,rect.y),point(rect.x,rect.y+rect.h),point(rect.x+rect.w,rect.y+rect.h)];
  return{
    left:Math.min(...points.map(p=>p.x)),
    right:Math.max(...points.map(p=>p.x)),
    bottom:Math.min(...points.map(p=>p.y)),
    top:Math.max(...points.map(p=>p.y)),
  };
}

export function rectsIntersect(a:CanvasRect,b:CanvasRect):boolean {
  return a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y;
}

/** Return a safe raster upscaling factor for fallback captures, or null if the base size is already too large. */
export function rasterRegionScaleFactor(rect:CanvasRect,maxSide=8192,maxPixels=16_000_000,maxFactor=4/1.5):number|null {
  const width=Math.max(1,Math.ceil(rect.w));
  const height=Math.max(1,Math.ceil(rect.h));
  if(width>maxSide||height>maxSide||width*height>maxPixels)return null;
  return Math.max(1,Math.min(maxFactor,maxSide/Math.max(width,height),Math.sqrt(maxPixels/(width*height))));
}

/** Check whether a canvas point falls inside a possibly rotated rectangle. */
export function pointInRotatedRect(point:{x:number;y:number},rect:CanvasRect,rotationDegrees=0):boolean {
  const cx=rect.x+rect.w/2;
  const cy=rect.y+rect.h/2;
  const dx=point.x-cx;
  const dy=point.y-cy;
  if(!rotationDegrees)return Math.abs(dx)<=rect.w/2&&Math.abs(dy)<=rect.h/2;
  const rad=-rotationDegrees*Math.PI/180;
  const cos=Math.cos(rad);
  const sin=Math.sin(rad);
  const localX=dx*cos-dy*sin;
  const localY=dx*sin+dy*cos;
  return Math.abs(localX)<=rect.w/2&&Math.abs(localY)<=rect.h/2;
}

/** Round a finite number to 2 decimal places and normalize -0 to 0. */
export function roundToTwoDecimals(value:number):number {
  const rounded=Math.round((value+Number.EPSILON)*100)/100;
  return Object.is(rounded,-0)?0:rounded;
}

/** Parse a user-entered decimal string (accepting '.' or ',') within [min, max], rounded to 2 decimal places. */
export function parseExactDecimal(raw:string,min:number,max:number):number|null {
  const trimmed=raw.trim();
  if(!trimmed)return null;
  const value=Number(trimmed.replace(',','.'));
  if(!Number.isFinite(value)||value<min||value>max)return null;
  return roundToTwoDecimals(value);
}

/** Wrap a rotation angle into [-180, 180] with 2-decimal precision. */
export function normalizeRotationDegrees(angle:number):number {
  if(!Number.isFinite(angle))return 0;
  const wrapped=(((angle+180)%360)+360)%360-180;
  const rounded=roundToTwoDecimals(wrapped);
  return rounded===-180&&angle>0?180:rounded;
}

export type OrderedPageLayer<C, S> =
  | { type: 'cover'; item: C }
  | { type: 'stamp'; item: S };

/**
 * Order page overlays so committed covers and applied stamps render in chronological
 * order, while still-editable (floating) stamps always render above committed content.
 */
export function sortPageLayers<
  C extends { order: number },
  S extends { order: number; applied?: boolean }
>(covers: readonly C[], stamps: readonly S[]): Array<OrderedPageLayer<C, S>> {
  const committed: Array<
    | { type: 'cover'; item: C; order: number }
    | { type: 'stamp'; item: S; order: number }
  > = [
    ...covers.map((item) => ({ type: 'cover' as const, item, order: item.order })),
    ...stamps
      .filter((item) => Boolean(item.applied))
      .map((item) => ({ type: 'stamp' as const, item, order: item.order })),
  ];
  committed.sort((a, b) => a.order - b.order);

  const floating: Array<OrderedPageLayer<C, S>> = stamps
    .filter((item) => !item.applied)
    .map((item) => ({ type: 'stamp' as const, item }));

  return [
    ...committed.map((entry): OrderedPageLayer<C, S> =>
      entry.type === 'cover'
        ? { type: 'cover', item: entry.item }
        : { type: 'stamp', item: entry.item }
    ),
    ...floating,
  ];
}



