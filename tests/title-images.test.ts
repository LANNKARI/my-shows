import {test} from 'node:test';import assert from 'node:assert/strict';
import {titleImages} from '../src/lib/title-images';import {originalImageUrl} from '../src/lib/tmdb-image';
test('posters upgrade only recognized TMDB sizes and preserve uploads',()=>{
 assert.equal(originalImageUrl('https://image.tmdb.org/t/p/w500/abc.jpg'),'https://image.tmdb.org/t/p/original/abc.jpg');
 for(const url of ['/local.webp','https://example.test/a.jpg','data:image/png,test'])assert.equal(originalImageUrl(url),url);
});
test('image metadata uses correct TMDB type, excludes unsafe paths, deduplicates and limits results',async()=>{
 for(const kind of ['movie','series']){
  const result=await titleImages(15,kind,{apiKey:'fixture',imageFetcher:async()=>new Response('',{status:503}),fetcher:async input=>{
   const url=new URL(String(input));assert.equal(url.pathname,`/3/${kind==='movie'?'movie':'tv'}/15/images`);assert.equal(url.searchParams.get('include_image_language'),'ru,en,null');
   return new Response(JSON.stringify({backdrops:[{file_path:'/a.jpg',width:1600,height:900},{file_path:'/a.jpg'},{file_path:'https://evil.test/a.jpg'},...Array.from({length:30},(_,i)=>({file_path:`/img${i}.jpg`}))],posters:[{file_path:'/poster.jpg'}]}));
  }});assert.equal(result.length,24);assert.equal(result[0].original,'https://image.tmdb.org/t/p/original/a.jpg');assert.equal(result[0].thumbnail,'https://image.tmdb.org/t/p/w780/a.jpg');assert.equal(result[0].width,1600);
 }
});
test('missing images are empty, upstream failures stay distinguishable',async()=>{
 assert.deepEqual(await titleImages(1,'movie',{apiKey:'fixture',fetcher:async()=>new Response('{"backdrops":[]}')}),[]);
 await assert.rejects(titleImages(1,'movie',{apiKey:'fixture',fetcher:async()=>new Response('{}',{status:503})}));
});

test('visual comparison merges text overlays, crops and recompression but keeps different scenes',async()=>{
 const sharp=(await import('sharp')).default;
 const {imageFingerprint,similarImages}=await import('../src/lib/image-similarity');
 const source=Buffer.from('<svg width="640" height="360"><rect width="640" height="360" fill="#8ec8ca"/><circle cx="190" cy="160" r="105" fill="#244253"/><rect x="370" y="90" width="130" height="230" fill="#bc7749"/><path d="M0 330L230 180L490 360Z" fill="#55736a"/></svg>');
 const base=await sharp(source).jpeg({quality:95}).toBuffer();
 const text=await sharp(base).composite([{input:Buffer.from('<svg width="640" height="360"><rect x="380" y="140" width="200" height="36" fill="white"/><text x="390" y="167" font-size="30" fill="black">TITLE 2026</text></svg>')}]).jpeg({quality:65}).toBuffer();
 const crop=await sharp(base).extract({left:32,top:18,width:576,height:324}).resize(640,360).jpeg({quality:70}).toBuffer();
 const other=await sharp(Buffer.from('<svg width="640" height="360"><rect width="640" height="360" fill="#30304b"/><path d="M10 300L320 30L600 300Z" fill="#dcbd7b"/></svg>')).jpeg().toBuffer();
 const a=await imageFingerprint(base);assert.equal(similarImages(a,await imageFingerprint(text)),true);assert.equal(similarImages(a,await imageFingerprint(crop)),true);assert.equal(similarImages(a,await imageFingerprint(other)),false);
 const calls:string[]=[];
 const images=await titleImages(1,'movie',{apiKey:'fixture',fetcher:async()=>new Response(JSON.stringify({backdrops:[{file_path:'/text.jpg',iso_639_1:'en',width:2000,height:1000},{file_path:'/base.jpg',iso_639_1:null,width:1920,height:1080},{file_path:'/crop.jpg',iso_639_1:null,width:640,height:360},{file_path:'/different.jpg',iso_639_1:null,width:640,height:360}]})),imageFetcher:async input=>{calls.push(String(input));return new Response(String(input).includes('/different.jpg')?other:String(input).includes('/crop.jpg')?crop:base)}});
 assert.equal(images.length,2);assert.ok(images[0].original.endsWith('/base.jpg'));assert.ok(images[1].original.endsWith('/different.jpg'));assert.equal(calls.some(url=>url.endsWith('/text.jpg')),false);
});
test('an image CDN failure keeps the metadata gallery usable',async()=>{
 const images=await titleImages(1,'movie',{apiKey:'fixture',fetcher:async()=>new Response('{"backdrops":[{"file_path":"/a.jpg"},{"file_path":"/b.jpg"}]}'),imageFetcher:async()=>new Response('',{status:503})});assert.equal(images.length,2);
});
