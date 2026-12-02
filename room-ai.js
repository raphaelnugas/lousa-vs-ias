'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const { Readable } = require('node:stream');

const privateHosts = new Set((process.env.AI_ALLOW_PRIVATE_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean));
const blocked = new net.BlockList();
for (const [ip, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',4],['240.0.0.0',4]]) blocked.addSubnet(ip, prefix);
function publicAddress(address) {
  if (net.isIP(address) === 4) return !blocked.check(address);
  return net.isIP(address) === 6 && /^[23]/.test(address) && !/^2001:db8:|^2002:/i.test(address);
}
function endpoint(base, operation) {
  const u = new URL(base);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Use uma Base URL http/https sem credenciais no endereço.');
  u.hash = ''; u.search = '';
  u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '') + (operation === 'models' ? '/models' : '/chat/completions');
  return u;
}
// Resolve uma vez e usa o mesmo IP na conexão; redirecionamentos não são seguidos.
async function requestAi(ai, operation, body, signal) {
  const url = endpoint(ai.baseUrl, operation), host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true });
  if (!addresses.length || (!privateHosts.has(host) && addresses.some(a => !publicAddress(a.address)))) throw new Error('A Base URL precisa apontar para um servidor público.');
  signal?.throwIfAborted();
  const headers = { Accept: 'application/json, text/event-stream' };
  if (ai.apiKey) headers.Authorization = 'Bearer ' + ai.apiKey;
  const payload = operation === 'models' ? null : JSON.stringify({ ...body, model: ai.model });
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: payload ? 'POST' : 'GET', headers, signal,
      lookup: (_host, options, cb) => options.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family),
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) { res.destroy(); return reject(new Error('A API redirecionou a chamada. Informe a Base URL final.')); }
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }));
    });
    req.setTimeout(30000, () => req.destroy(new Error('A API não respondeu em 30 s.')));
    req.on('error', reject); req.end(payload);
  });
}
const publicAis = ais => ais.map(({ apiKey, compat, ...ai }) => ({ ...ai, hasKey: !!apiKey }));
function normalizeAis(input, old = []) {
  if (!Array.isArray(input) || input.length > 50) throw new Error('Cadastre no máximo 50 IAs por sala.');
  const ids = new Set();
  return input.map(ai => {
    const id = String(ai.id || '');
    if (!/^[a-z0-9_-]{1,60}$/i.test(id) || ids.has(id)) throw new Error('Identificador de IA inválido ou duplicado.');
    ids.add(id);
    const previous = old.find(a => a.id === id), keySource = previous || old.find(a => a.id === ai.credentialFrom), baseUrl = String(ai.baseUrl || '').trim().slice(0, 1000), model = String(ai.model || '').trim().slice(0, 200);
    if (baseUrl) endpoint(baseUrl, 'chat');
    const sameEndpoint = keySource && keySource.baseUrl === baseUrl;
    return { id, name: String(ai.name || '').trim().slice(0, 40), baseUrl, model, enabled: !!ai.enabled,
      apiKey: String(ai.apiKey || (sameEndpoint ? keySource.apiKey : '') || '').trim().slice(0, 2000),
      compat: previous && sameEndpoint && previous.model === model ? { ...previous.compat } : {},
    };
  });
}
const DEFAULT_RULES = { duration: 120, lang: 'português do Brasil', shareWrong: true, letterHint: false, parallel: 2, perReply: 3, effort: 'min', minInterval: 500, imgSize: 512 };
function normalizeRules(input = {}) {
  const clamp = (key, min, max) => Math.min(max, Math.max(min, Number.isFinite(+input[key]) ? +input[key] : DEFAULT_RULES[key]));
  return { duration: clamp('duration',15,900), lang: String(input.lang || DEFAULT_RULES.lang).slice(0,80), shareWrong: input.shareWrong !== false, letterHint: !!input.letterHint,
    parallel: Math.floor(clamp('parallel',1,4)), perReply: Math.floor(clamp('perReply',1,5)), effort: input.effort === 'default' ? 'default' : 'min', minInterval: clamp('minInterval',0,10000), imgSize: [256,384,512,768].includes(+input.imgSize) ? +input.imgSize : 512 };
}
const activeAis = ais => ais.filter(a => a.enabled && a.baseUrl && a.model);
function items(text, final) {
  const parts = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').split(/\n|[,;|/]|\.\s|\s+ou\s+|\s+or\s+/i);
  if (!final) parts.pop();
  return parts.map(s => s.replace(/^\s*(\d+[.)]|[-*•])\s*/, '').replace(/^(palpites?|respostas?|chutes?|guess(es)?)\s*[:=–-]\s*/i, '').replace(/[*_`"“”()[\]{}]/g, ' ').replace(/[.!?:]+$/, '').trim()).filter(s => /[\p{L}\p{N}]/u.test(s)).map(s => s.slice(0,120));
}
async function textLimited(res) {
  const reader = res.body.getReader(), chunks = []; let size = 0;
  try { for (;;) { const {value,done} = await reader.read(); if(done)break; size += value.length; if(size > 2e6)throw new Error('Resposta da API grande demais.'); chunks.push(Buffer.from(value)); } }
  finally { reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}
async function streamText(res, emit) {
  const reader = res.body.getReader(), decoder = new TextDecoder(); let buffer = '', text = '', size = 0, finish = null, thinking = false;
  const line = s => {
    if (!s.startsWith('data:')) return false;
    const payload = s.slice(5).trim(); if(payload === '[DONE]')return true;
    let j;try { j=JSON.parse(payload); } catch {return false;}
    if(j.error)throw new Error(String(j.error.message || 'Erro no streaming').slice(0,160));
    const ch=j.choices?.[0], delta=ch?.delta || ch?.message || {};
    let piece=delta.content ?? delta.text ?? ch?.text ?? (/output_text\.delta$/.test(j.type||'') ? j.delta : '');
    if(Array.isArray(piece))piece=piece.map(p=>p.text||p.content||'').join('');
    if(delta.reasoning_content || delta.reasoning)thinking=true;
    finish=ch?.finish_reason || finish;
    if(typeof piece==='string' && piece){ text+=piece;if(emit(text,false))return true; }
    return false;
  };
  try {
    for (;;) {
      const {value,done}=await reader.read();if(done)break;
      size+=value.length;if(size>2e6)throw new Error('Resposta da API grande demais.');
      buffer+=decoder.decode(value,{stream:true});let i;
      while((i=buffer.indexOf('\n'))>=0){const s=buffer.slice(0,i).trim();buffer=buffer.slice(i+1);if(line(s))return {text,finish,thinking};}
    }
    if(buffer.trim())line(buffer.trim());
    return {text,finish,thinking};
  } finally {reader.cancel().catch(()=>{});}
}
function labels(ais) {
  const seen = new Map();
  return new Map(ais.map(ai => {const base=ai.name||ai.model, n=(seen.get(base)||0)+1;seen.set(base,n);return [ai.id,base+(n>1?' #'+n:'')];}));
}
function startEngine({ ais, rules, hint, image, history, onGuess, onStatus }) {
  let running = true; const names=labels(activeAis(ais)), lanes=new Map(), controllers=new Set();
  for(const ai of activeAis(ais))lanes.set(ai.id,{ai,name:names.get(ai.id),inflight:0,lastImage:null,lastLaunch:0,waitUntil:0,said:new Set(),guesses:[],sent:0,done:0,errors:0,empty:0,lat:[],total:[],lastErr:''});
  const stats=()=>[...lanes.values()].map(l=>({id:l.ai.id,name:l.name,sent:l.sent,done:l.done,errors:l.errors,empty:l.empty,guesses:l.guesses.length,lat:[...l.lat],total:[...l.total],lastErr:l.lastErr,pending:running?l.inflight:0}));
  const notify=()=>onStatus(stats());
  async function launch(l,img) {
    const ctrl=new AbortController(), started=Date.now(); let timedOut=false,used=0,first=false;
    const timer=setTimeout(()=>{timedOut=true;ctrl.abort();},Math.min(60000,Math.max(500,Number(process.env.AI_REQUEST_TIMEOUT_MS)||30000)));
    controllers.add(ctrl);l.inflight++;l.sent++;l.lastImage=img;l.lastLaunch=started;notify();
    const emit=(text,final)=>{
      for(const guess of items(text,final).slice(used,rules.perReply)){
        used++;if(!running)return true;
        const key=guess.toLocaleLowerCase();if(l.said.has(key))continue;
        l.said.add(key);l.guesses.push(guess);
        if(!first){first=true;l.done++;l.lat.push(Date.now()-started);}
        onGuess(l.name,guess);if(!running)return true;
      }
      return used>=rules.perReply;
    };
    try {
      const c=l.ai.compat; c.tok ??= 'max_tokens';c.maxTok ??=400;c.stream ??=true;if(c.effort===undefined)c.effort=0;
      let out;
      for(let attempt=0;attempt<8;attempt++){
        let prompt=`Adivinhe o desenho. Responda somente ${rules.perReply} palpites diferentes de 1 a 3 palavras, separados por vírgula, em ${rules.lang}. Não explique.`;
        if(rules.letterHint)prompt+=` Dica: ${hint.join(' + ')} letras.`;
        const wrong=rules.shareWrong?history().slice(-40).map(x=>x.word):l.guesses.slice(-30);
        if(wrong.length)prompt+=' Não repita estes palpites errados: '+wrong.join(', ')+'.';
        const body={model:l.ai.model,stream:c.stream,messages:[{role:'system',content:'Você joga um jogo de adivinhar desenhos. Responda somente palpites curtos.'},{role:'user',content:[{type:'text',text:prompt},{type:'image_url',image_url:{url:img,...(c.detail===false?{}:{detail:'low'})}}]}]};
        if(c.tok)body[c.tok]=c.maxTok;
        if(rules.effort!=='default' && c.effort!==null)body.reasoning_effort=['none','minimal','low'][c.effort];
        const res=await requestAi(l.ai,'chat',body,ctrl.signal);
        if(res.ok){
          if(/event-stream/i.test(res.headers.get('content-type')||''))out=await streamText(res,emit);
          else{const j=JSON.parse(await textLimited(res)),ch=j.choices?.[0];let text=ch?.message?.content||'';if(Array.isArray(text))text=text.map(p=>p.text||'').join('');out={text,finish:ch?.finish_reason,thinking:!!ch?.message?.reasoning_content};}
          break;
        }
        const txt=await textLimited(res);
        if(res.status===400 || res.status===422){
          if(/reasoning/i.test(txt) && body.reasoning_effort){c.effort=c.effort<2?c.effort+1:null;continue;}
          if(/max_tokens/i.test(txt) && c.tok==='max_tokens'){c.tok='max_completion_tokens';continue;}
          if(/max_completion_tokens/i.test(txt) && c.tok==='max_completion_tokens'){c.tok='';continue;}
          if(/detail/i.test(txt) && c.detail!==false){c.detail=false;continue;}
          if(/stream/i.test(txt) && c.stream){c.stream=false;continue;}
        }
        if(res.status>=500 && /empty|no (usable )?output/i.test(txt) && c.maxTok<4096){c.maxTok=Math.min(4096,c.maxTok*4);continue;}
        const retry=Number(res.headers.get('retry-after'));
        l.waitUntil=Date.now()+(Number.isFinite(retry)&&retry>0?Math.min(30,retry)*1000:3000);
        let msg='';try{msg=JSON.parse(txt).error?.message||'';}catch{}
        throw new Error('HTTP '+res.status+(msg?': '+String(msg).slice(0,160):''));
      }
      if(!out)throw new Error('A API recusou os parâmetros da requisição.');
      if(!running)return;
      emit(out.text,true);if(!first)l.done++;l.total.push(Date.now()-started);l.lastErr='';
      if(!used){
        l.empty++;l.lastErr='A API respondeu sem palpites.';l.lastImage=null;l.waitUntil=Date.now()+1000;
        if((out.finish==='length'||out.thinking)&&c.maxTok<4096)c.maxTok=Math.min(4096,c.maxTok*4);
        else if(l.empty>=2)c.stream=false;
        if(l.empty>=4)l.lastImage=img;
      }
    } catch(e) {
      if(!running)return;
      l.errors++;l.lastErr=timedOut?'A API não respondeu em 30 s.':String(e.message).split(l.ai.apiKey||'\0').join('[chave oculta]').slice(0,180);
      l.waitUntil=Math.max(l.waitUntil,Date.now()+3000);l.lastImage=null;
    } finally {clearTimeout(timer);controllers.delete(ctrl);l.inflight--;if(running)notify();}
  }
  const pump=()=>{
    if(!running)return;const img=image();if(!img)return;
    let pending=[...lanes.values()].reduce((sum,l)=>sum+l.inflight,0);
    for(const l of lanes.values()){
      if(pending>=8)break;
      if(l.inflight>=rules.parallel||l.lastImage===img||Date.now()<l.waitUntil||Date.now()-l.lastLaunch<Math.max(250,rules.minInterval))continue;
      pending++;launch(l,img);
    }
  };
  const interval=setInterval(pump,200);
  return {stats,stop(){running=false;clearInterval(interval);controllers.forEach(c=>c.abort());},wake:pump};
}

module.exports = { requestAi, publicAis, normalizeAis, normalizeRules, activeAis, DEFAULT_RULES, startEngine, textLimited };
