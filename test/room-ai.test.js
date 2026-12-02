const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

let server, mock, base, provider;
const calls = [], streams = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 8000) { const end=Date.now()+timeout;while(Date.now()<end){const result=fn();if(result)return result;await pause(30);}throw new Error('Timed out waiting for condition'); }
function client(pid) {
  let cookie = '';
  const c={pid,events:[],async request(url,body){
    const res=await fetch(base+url,{method:body===undefined?'GET':'POST',headers:{...(cookie?{Cookie:cookie}:{}),'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
    return res;
  },async json(url,body){const res=await c.request(url,body);return {status:res.status,...await res.json()};},async join(code){
    c.code=code;const res=await c.request('/api/events?'+new URLSearchParams({room:code,pid,name:pid}));
    assert.equal(res.status,200);const reader=res.body.getReader();streams.push(reader);
    (async()=>{let buffer='';for(;;){const {value,done}=await reader.read();if(done)break;buffer+=new TextDecoder().decode(value);let i;while((i=buffer.indexOf('\n\n'))>=0){const block=buffer.slice(0,i);buffer=buffer.slice(i+2);for(const line of block.split('\n'))if(line.startsWith('data: '))c.events.push(JSON.parse(line.slice(6)));}}})().catch(()=>{});
    await until(()=>c.events.some(e=>e.type==='state'));return c;
  },act(body){return c.json('/api/act',{room:c.code,pid,...body});},config(ais,rules={}){return c.json('/api/ais',{room:c.code,pid,ais,rules});}};
  return c;
}
const image = value => 'data:image/png;base64,'+Buffer.from(value).toString('base64');
const ai = (model='vision') => ({id:'test-ai',name:'IA da sala',baseUrl:provider,apiKey:'fake-test-key',model,enabled:true});

before(async()=>{
  mock=http.createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;
    if(req.url.endsWith('/models')){res.setHeader('content-type','application/json');return res.end(JSON.stringify({data:[{id:'vision'}]}));}
    const body=JSON.parse(text);calls.push({body,authorization:req.headers.authorization});
    if(body.model==='hang')return;
    if(body.model==='bad-key'){res.writeHead(403,{'content-type':'application/json'});return res.end(JSON.stringify({error:{message:'Rejected fake-test-key'}}));}
    if(body.model==='adapt'&&body.max_tokens){res.writeHead(400,{'content-type':'application/json'});return res.end(JSON.stringify({error:{message:'Use max_completion_tokens instead of max_tokens'}}));}
    const guess=body.messages.some(m=>JSON.stringify(m).includes('c2Vjb25k'))?'sol':'lua';
    if(body.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:guess+', '}}]})+'\n\n');return res.end('data: [DONE]\n\n');}
    res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:guess},finish_reason:'stop'}]}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));provider='http://127.0.0.1:'+mock.address().port+'/v1';
  const allocator=http.createServer();await new Promise(r=>allocator.listen(0,'127.0.0.1',r));const port=allocator.address().port;await new Promise(r=>allocator.close(r));
  base='http://127.0.0.1:'+port;
  server=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',PUBLIC_URL:'',EXTRA_PORTS:'0',AI_ALLOW_PRIVATE_HOSTS:'127.0.0.1',AI_REQUEST_TIMEOUT_MS:'800'},stdio:'ignore'});
  for(let n=0;n<50;n++){try{await fetch(base);return;}catch{await pause(50);}}
  throw new Error('Server did not start');
});
after(async()=>{for(const r of streams)r.cancel().catch(()=>{});server?.kill();mock?.closeAllConnections();await new Promise(resolve=>mock.close(resolve));});

test('room owns AIs: guest draws, leader leaves, same AI keeps playing with its key',async()=>{
  const leader=client('leader01'),drawer=client('drawer01');
  const {code}=await leader.json('/api/room',{});await leader.join(code);await drawer.join(code);
  const config=await leader.config([ai()],{parallel:1,minInterval:250});assert.equal(config.status,200);assert.equal(config.ais[0].hasKey,true);assert.ok(!JSON.stringify(config).includes('fake-test-key'));
  assert.equal((await drawer.config([])).status,403);
  assert.equal((await drawer.json('/api/ais',{room:code,pid:leader.pid,ais:[]})).status,403);
  assert.equal((await drawer.request('/api/events?'+new URLSearchParams({room:code,pid:leader.pid}))).status,403);
  assert.equal((await drawer.act({type:'start',word:'sol'})).status,200);
  assert.equal((await drawer.act({type:'guess',ai:'forged',word:'sol'})).status,403);
  await drawer.act({type:'draw',ops:[{t:'a',u:image('first')}]});
  await until(()=>drawer.events.some(e=>e.type==='guess'&&e.word==='lua'));
  assert.equal(calls.at(-1).authorization,'Bearer fake-test-key');
  assert.ok(!JSON.stringify(calls.at(-1).body.messages).includes('sol'));
  await leader.act({type:'leave'});
  await until(()=>drawer.events.some(e=>e.type==='players'&&e.leader===drawer.pid&&e.nAis===1));
  const saved=await drawer.json('/api/ais?'+new URLSearchParams({room:code,pid:drawer.pid}));assert.equal(saved.ais[0].hasKey,true);
  const edited=await drawer.config(saved.ais,{parallel:1,minInterval:250});assert.equal(edited.ais[0].hasKey,true);
  await drawer.act({type:'draw',ops:[{t:'a',u:image('second')}]});
  const end=await until(()=>drawer.events.find(e=>e.type==='end'));
  assert.equal(end.result.winner.ai,true);assert.equal(end.result.winner.name,'IA da sala');assert.equal(calls.at(-1).authorization,'Bearer fake-test-key');
  assert.equal(end.result.aiStats[0].guesses,1);
  const scores=await until(()=>drawer.events.find(e=>e.type==='scores'&&e.scores.filter(s=>s.pts===1).length===2));assert.equal(scores.scores.filter(s=>s.pts===1).length,2);
  const isolated=client('isolated1'),room2=await isolated.json('/api/room',{});await isolated.join(room2.code);
  const empty=await isolated.json('/api/ais?'+new URLSearchParams({room:room2.code,pid:isolated.pid}));assert.equal(empty.ais.length,0);
});

test('API adaptation and live configuration work without browser inference',async()=>{
  const leader=client('leader02'),drawer=client('drawer02');const {code}=await leader.json('/api/room',{});await leader.join(code);await drawer.join(code);
  await drawer.act({type:'start',word:'sol'});
  await leader.config([ai('adapt')],{parallel:1,minInterval:250});
  const count=calls.length;
  await drawer.act({type:'draw',ops:[{t:'a',u:image('second')}]});
  await until(()=>drawer.events.some(e=>e.type==='end'));
  assert.ok(calls.length>=count+2);assert.ok(calls.at(-1).body.max_completion_tokens);
});

test('stalled APIs time out and publish an error to every participant',async()=>{
  const leader=client('leader03'),drawer=client('drawer03');const {code}=await leader.json('/api/room',{});await leader.join(code);await drawer.join(code);
  await leader.config([ai('hang')],{parallel:1});await drawer.act({type:'start',word:'sol'});await drawer.act({type:'draw',ops:[{t:'a',u:image('first')}]});
  const event=await until(()=>drawer.events.find(e=>e.type==='ai-status'&&e.stats[0]?.errors));
  assert.match(event.stats[0].lastErr,/não respondeu/);assert.equal(event.stats[0].pending,0);await drawer.act({type:'stop'});
});

test('private endpoints are blocked unless explicitly allowed by the server operator',async()=>{
  const child=spawn(process.execPath,['-e',`require('./room-ai').requestAi({baseUrl:'http://127.0.0.1:1234/v1',model:'test'},'chat',{},new AbortController().signal).then(()=>process.exit(1)).catch(e=>{if(!e.message.includes('público'))process.exit(2)})`],{cwd:path.join(__dirname,'..'),env:{...process.env,AI_ALLOW_PRIVATE_HOSTS:''},stdio:'ignore'});
  assert.equal(await new Promise(resolve=>child.on('exit',resolve)),0);
});

test('duplicating an AI preserves its protected key and provider errors redact it',async()=>{
  const leader=client('leader04');const {code}=await leader.json('/api/room',{});await leader.join(code);
  let saved=await leader.config([ai('bad-key')]);
  saved=await leader.config([...saved.ais,{...saved.ais[0],id:'copy-ai',credentialFrom:'test-ai'}]);
  assert.ok(saved.ais.every(a=>a.hasKey));assert.ok(!JSON.stringify(saved).includes('fake-test-key'));
  const error=await leader.json('/api/ai-request',{room:code,pid:leader.pid,aiId:'copy-ai',operation:'chat',body:{messages:[],stream:false}});
  assert.equal(error.status,403);assert.ok(!JSON.stringify(error).includes('fake-test-key'));assert.equal(calls.at(-1).authorization,'Bearer fake-test-key');
});
