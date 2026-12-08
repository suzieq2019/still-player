const fs=require('fs'), vm=require('vm');
function run(opts){
  const store={...(opts.store||{})}; let listeners={};
  const RT={logger:()=>Object.assign(()=>{}, {error(){}}), store:{get:(k,f)=>k in store?store[k]:f,set(k,v){store[k]=v},getBool:(k,d)=>k in store?store[k]==='true':d},
    fetchTimeout:(u,ms,o)=>opts.fetch?opts.fetch(u,ms,o):Promise.reject(new Error('Failed to fetch')), onRegistryReady(){}, toast(){}};
  const win={__vidaaRuntime:RT,__STREMIO_SERVER_URL__:'http://127.0.0.1:11470',__SERVER_HEALTH__:opts.health||{status:'unknown'}};
  const ctx={window:win,document:{addEventListener(t,f,c){listeners[t]=f},createElement:()=>({canPlayType:()=>'probably'})},location:{protocol:'https:',href:'https://tv.example/',origin:'https://tv.example'},
    URL,Date,JSON,Promise,Uint8Array,MediaSource:{isTypeSupported:()=>true},omi_platform:undefined,console};
  vm.createContext(ctx); vm.runInContext(fs.readFileSync('patches/head/player/direct-play.js','utf8'),ctx);
  return {dp:win.__directPlay, listeners, win};
}
(async()=>{
  const A=(c,m)=>{ if(!c){console.log('FAIL',m); process.exitCode=1} else console.log('ok  ',m)};
  let t=run({}); 
  A(await t.dp.decide('https://cdn.example.com/video.mp4')===true,'offline server + direct https -> direct (true)');
  A(await t.dp.decide('http://127.0.0.1:11470/hlsv2/abc/master.m3u8?mediaURL=x')===null,'server hlsv2 URL -> defer (null)');
  A(await t.dp.decide('magnet:?xt=urn:btih:abc')===null,'magnet -> defer (needs server)');
  A(await t.dp.decide('https://tv.example/webtorrent/x')===null,'webtorrent sw url -> defer');
  t=run({fetch:()=>Promise.resolve({ok:true})}); A(await t.dp.decide('https://cdn.example.com/video.mkv')===null,'server online -> upstream unchanged (null)');
  t=run({store:{stremio_direct_first:'false'}}); A(await t.dp.decide('https://cdn.example.com/video.mp4')===null,'setting off -> upstream unchanged');
  t=run({fetch:()=>Promise.resolve({ok:true})}); A(await t.dp.decide('https://cdn.example.com/video.mp4')===null,'server answers /settings -> defer');
  t=run({}); await t.dp.decide('https://cdn.example.com/video.mp4');
  const msg=t.dp.explain({code:83,message:'Video is not supported',stream:{url:'http://127.0.0.1:11470/hlsv2/x/master.m3u8'}});
  A(/offline/.test(msg)&&/codec compatibility is unconfirmed/.test(msg),'explain(83 via offline server) -> honest message: '+msg.slice(0,70)+'...');
  A(/not reachable/.test(t.dp.explain({code:60,stream:{url:'magnet:?x'}})),'explain(60) -> server needed');
  A(t.dp.explain({code:83,stream:{url:'https://cdn.example.com/a.mp4'}})===null,'explain(83 direct, no evidence) -> null (falls back to generic neutral text)');
  const mp4=new Uint8Array(64); mp4.set([0,0,0,24,0x66,0x74,0x79,0x70]); 
  A(t.dp._sniff(mp4.buffer).container.startsWith('iso-bmff'),'sniff mp4'); 
  const mkv=new Uint8Array(64); mkv.set([0x1A,0x45,0xDF,0xA3]); A(t.dp._sniff(mkv.buffer).container.startsWith('matroska'),'sniff mkv');
  A(!JSON.stringify(t.dp.snapshot()).includes('video.mp4'),'snapshot never contains URL paths (token-safe)');
  A(t.dp.snapshot().capabilities.canPlayType['mp4 h264+aac']==='probably','capability matrix present');
  A(t.dp.audioTapBlocked({currentSrc:'https://cdn.example.com/a.mp4',crossOrigin:null})===true,'audio tap blocked for cross-origin direct media');
  A(t.dp.audioTapBlocked({currentSrc:'http://127.0.0.1:11470/hlsv2/x',crossOrigin:null})===false,'audio tap unchanged for server URLs');
  A(t.dp.audioTapBlocked({currentSrc:'blob:https://tv.example/abc',crossOrigin:null})===false,'audio tap unchanged for blob (hls.js)');
})();
