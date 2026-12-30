// ==UserScript==
// @name         Siscomex Carga ⇄ Radar Navio/CE Mercante
// @namespace    https://jefflino7.github.io/radar-navio-ce/
// @version      1.5.0
// @description  [DESATIVADO em 30/12/2026 — não faz nada; a CE volta a ser consultada e preenchida à mão.] Consulta de CE Mercante por consignatário: preenche o CNPJ e o período, lê todas as páginas do resultado, cruza com os BLs do Radar e grava a CE (com situação e navio do manifesto). O captcha e o login com certificado continuam com o usuário.
// @author       Jefferson Lino
// @match        https://www4c.receita.fazenda.gov.br/carga-web/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @run-at       document-idle
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/siscarga-radar-navio-ce.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/siscarga-radar-navio-ce.user.js
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;
  // DESATIVADO em 30/12/2026 a pedido do Jeferson: o robô não consulta nem grava CE (nada vai para o Radar nem para o Sigraweb).
  // Para reativar, troque para false e publique uma versão nova.
  const DESATIVADO = true;
  if (DESATIVADO) { console.info('[Siscomex Carga ⇄ Radar] robô desativado: consulta de CE manual.'); return; }

  // ---------- configuração (pública: a segurança vem do login e das regras do Firestore) ----------
  const FB_KEY = 'AIzaSyCQ2cAMlUIt2c6Re9UZyI8KWBCca8FL9Hc';
  const FB_PROJ = 'aduana-radar-navio';
  // banco trocado (projeto Firebase novo): o login antigo não vale mais, pede de novo
  if (GM_getValue('radar_proj') !== FB_PROJ) { ['radar_refresh', 'radar_ultima', 'radar_ultima_inc', 'radar_ultima_full', 'sc_cache', 'sc_atual', 'sc_ultimo'].forEach(k => GM_deleteValue(k)); GM_setValue('radar_proj', FB_PROJ); }
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const RADAR_URL = 'https://jefflino7.github.io/radar-navio-ce/';
  const BASE = 'https://www4c.receita.fazenda.gov.br/carga-web/';
  const URL_FORM = BASE + 'ConsultarCargaConsignatarioMenu.do';
  const DIAS_CHEGADA = 15;      // consulta processos com chegada em até N dias (ou sem previsão)
  const MESES_ATRAS = 3;        // período máximo de emissão do BL

  const norm = s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]/g, '');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const ms = v => { if (!v) return null; const t = Date.parse(String(v).replace(/([+-]\d\d)(\d\d)$/, '$1:$2')); return isNaN(t) ? null : t; };
  const ceValida = v => { const d = String(v || '').replace(/\D/g, ''); return d.length === 15 && !/^0+$/.test(d) ? d : ''; };
  const cnpjFmt = v => { const d = String(v || '').replace(/\D/g, ''); return d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : (v || ''); };
  const blValido = v => { const s = String(v || '').trim(); return s && !/^ag\.?\s*embarq/i.test(s) && !/^ag\s/i.test(s) ? s : ''; };
  const fmt = t => t ? new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  const idAuto = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), b => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');

  function gm(method, url, body, headers = {}) {
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method, url, headers: { 'Content-Type': 'application/json', ...headers },
      data: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      onload: r => { let j = null; try { j = JSON.parse(r.responseText || 'null'); } catch (e) { } r.status >= 200 && r.status < 300 ? ok(j) : no({ status: r.status, body: j }); },
      onerror: e => no({ status: 0, body: e })
    }));
  }

  // ---------- login no Radar (Firebase Auth) ----------
  let idToken = null, idTokenExp = 0;
  async function token() {
    if (idToken && Date.now() < idTokenExp - 60000) return idToken;
    const rt = GM_getValue('radar_refresh');
    if (!rt) throw new Error('LOGIN');
    const r = await gm('POST', `https://securetoken.googleapis.com/v1/token?key=${FB_KEY}`,
      `grant_type=refresh_token&refresh_token=${encodeURIComponent(rt)}`, { 'Content-Type': 'application/x-www-form-urlencoded' })
      .catch(() => { GM_deleteValue('radar_refresh'); throw new Error('LOGIN'); });
    idToken = r.id_token; idTokenExp = Date.now() + (+r.expires_in) * 1000;
    GM_setValue('radar_refresh', r.refresh_token);
    return idToken;
  }
  async function entrar(email, senha) {
    const r = await gm('POST', `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_KEY}`,
      { email, password: senha, returnSecureToken: true });
    idToken = r.idToken; idTokenExp = Date.now() + (+r.expiresIn) * 1000;
    GM_setValue('radar_refresh', r.refreshToken);   // guarda só o token de renovação, nunca a senha
    GM_setValue('radar_email', r.email);
  }

  // ---------- Firestore REST ----------
  const toFS = v => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(toFS) } };
    if (typeof v === 'object') return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFS(x)])) } };
    return { stringValue: String(v) };
  };
  const fromFS = f => {
    if (!f) return null;
    if ('stringValue' in f) return f.stringValue;
    if ('integerValue' in f) return +f.integerValue;
    if ('doubleValue' in f) return f.doubleValue;
    if ('booleanValue' in f) return f.booleanValue;
    if ('nullValue' in f) return null;
    if ('timestampValue' in f) return Date.parse(f.timestampValue);
    if ('arrayValue' in f) return (f.arrayValue.values || []).map(fromFS);
    if ('mapValue' in f) return Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, fromFS(x)]));
    return null;
  };
  const nome = (col, id) => `projects/${FB_PROJ}/databases/(default)/documents/${col}/${id}`;
  async function lerDocs(names) {
    const out = {};
    for (let i = 0; i < names.length; i += 100) {
      const r = await gm('POST', `${FS}:batchGet`, { documents: names.slice(i, i + 100) }, { Authorization: 'Bearer ' + await token() });
      for (const x of r || []) {
        if (x.found) out[x.found.name] = Object.fromEntries(Object.entries(x.found.fields || {}).map(([k, v]) => [k, fromFS(v)]));
        else if (x.missing) out[x.missing] = null;
      }
    }
    return out;
  }
  async function gravar(writes) {
    for (let i = 0; i < writes.length; i += 400) {
      await gm('POST', `${FS}:commit`, { writes: writes.slice(i, i + 400) }, { Authorization: 'Bearer ' + await token() });
    }
  }
  const wUpd = (col, id, obj) => ({ update: { name: nome(col, id), fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toFS(v)])) }, updateMask: { fieldPaths: Object.keys(obj).map(k => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : '`' + k + '`') } });
  const wNovo = (col, id, obj) => ({ update: { name: nome(col, id), fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toFS(v)])) } });

  const soDig = v => String(v || '').replace(/\D/g, '');
  const hoje = () => new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const mmaaaa = t => { const d = new Date(t); return String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(); };
  const dataBR = (d, h) => { const m = String(d || '').match(/(\d\d)\/(\d\d)\/(\d{4})/); if (!m) return null; const [hh, mi, ss] = String(h || '00:00:00').split(':').map(Number); return new Date(+m[3], +m[2] - 1, +m[1], hh || 0, mi || 0, ss || 0).getTime(); };

  // ---------- Radar: processos ativos (só os campos necessários) ----------
  const CAMPOS = ['codigo', 'importador', 'cnpj', 'bl', 'docCarga', 'ceMercante', 'etaAtual', 'dtEmbarque', 'encerrado', 'ceConsultadoEm', 'navio', 'imo', 'ceSituacao'];
  async function processosRadar(forcar) {
    const cache = GM_getValue('sc_cache');
    if (!forcar && cache && Date.now() - cache.em < 60 * 60000) return cache.l;   // lista lida 1×/hora (cota grátis do Firebase)
    const l = []; let tk = '';
    do {
      const q = CAMPOS.map(c => 'mask.fieldPaths=' + c).join('&');
      const r = await gm('GET', `${FS}/ra_processos?pageSize=300&${q}${tk ? '&pageToken=' + encodeURIComponent(tk) : ''}`, null, { Authorization: 'Bearer ' + await token() });
      for (const d of (r && r.documents) || []) {
        const p = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromFS(v)]));
        p.id = d.name.split('/').pop();
        if (!p.encerrado) l.push(p);
      }
      tk = r && r.nextPageToken;
    } while (tk);
    GM_setValue('sc_cache', { em: Date.now(), l });
    return l;
  }
  // depois de gravar, atualiza a lista guardada em vez de ler tudo de novo (antes: ~450 leituras por CNPJ consultado)
  function atualizarCache(pat) {
    const c = GM_getValue('sc_cache'); if (!c || !c.l) return;
    c.l.forEach(p => { if (pat[p.id]) Object.assign(p, pat[p.id]); });
    GM_setValue('sc_cache', c);
  }
  const blDe = p => blValido(p.bl) || blValido(p.docCarga);
  // fila do dia: tem BL e CNPJ, não tem CE, chega em até N dias (ou sem previsão) e ainda não foi consultado hoje
  // CNPJs em que o usuário deste computador não tem autorização no Siscomex Carga: ficam fora da fila por 7 dias
  const DIAS_PULO = 7;
  function pulados() {
    const o = GM_getValue('sc_pular') || {}, lim = Date.now() - DIAS_PULO * 86400000;
    for (const k of Object.keys(o)) if (!o[k] || o[k].em < lim) delete o[k];
    return o;
  }
  function pular(a) { const o = pulados(); o[a.cnpj] = { em: Date.now(), importador: a.importador || '' }; GM_setValue('sc_pular', o); }
  function montarFila(procs) {
    const lim = Date.now() + DIAS_CHEGADA * 86400000, h = hoje();
    const pend = procs.filter(p => !ceValida(p.ceMercante) && blDe(p) && soDig(p.cnpj).length === 14 &&
      (!p.etaAtual || p.etaAtual <= lim) && !(p.ceConsultadoEm && new Date(p.ceConsultadoEm).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) === h));
    const g = {};
    for (const p of pend) { const c = soDig(p.cnpj); (g[c] = g[c] || { cnpj: c, importador: p.importador || '', procs: [] }).procs.push(p); }
    const pul = pulados(); Object.keys(pul).forEach(c => delete g[c]);
    return Object.values(g).sort((a, b) => Math.min(...a.procs.map(p => p.etaAtual || 9e15)) - Math.min(...b.procs.map(p => p.etaAtual || 9e15)));
  }
  function periodo(grupo) {
    const agora = Date.now(), minimo = new Date(); minimo.setMonth(minimo.getMonth() - MESES_ATRAS);
    let ini = agora;
    for (const p of grupo.procs) { const t = p.dtEmbarque || (p.etaAtual ? p.etaAtual - 60 * 86400000 : agora - 45 * 86400000); ini = Math.min(ini, t); }
    ini = Math.max(ini - 15 * 86400000, minimo.getTime());
    return { de: mmaaaa(ini), ate: mmaaaa(agora) };
  }

  // ---------- Siscomex Carga: leitura do resultado ----------
  function lerCartoes(doc) {
    return [...doc.querySelectorAll('fieldset.escala')].map(f => {
      const ce = soDig((f.querySelector('h3 a') || f.querySelector('h3') || {}).textContent);
      const d = {}; const dts = f.querySelectorAll('dl dt'), dds = f.querySelectorAll('dl dd');
      dts.forEach((dt, i) => { d[dt.textContent.replace(/[:\s]+$/, '').trim()] = (dds[i] ? dds[i].textContent : '').replace(/\s+/g, ' ').trim(); });
      const tds = [...f.querySelectorAll('tbody td')].map(td => td.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
      const emb = tds.find(t => / - /.test(t)) || '';
      const m = emb.match(/^(\d{7})\s*-\s*(.+)$/);
      return {
        ce, bl: d['Nr. do BL'] || '', tipo: d['Tipo'] || '', origem: d['Porto de Origem'] || '', situacao: d['Situação'] || '',
        situacaoEm: dataBR(d['Data da Situação'], d['Hora da Situação']), manifesto: tds.find(t => /^\d{13}$/.test(t)) || '',
        imo: m ? m[1] : '', navio: m ? m[2].replace(/\s*\(EX:.*\)\s*$/i, '').trim() : emb
      };
    }).filter(c => ceValida(c.ce));
  }
  function campos(form) { const o = {}; form.querySelectorAll('input').forEach(i => { if (i.name) o[i.name] = i.value; }); return o; }
  async function proximaPagina(form) {
    const f = campos(form); f.direcaoPaginacao = 'p';
    const r = await fetch(form.getAttribute('action') || (BASE + 'ConsultarCargaConsignatarioExibirCargas.do'), {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(f).toString()
    });
    const buf = await r.arrayBuffer();
    const cs = (r.headers.get('content-type') || '').match(/charset=([\w-]+)/i);
    const html = new TextDecoder(cs ? cs[1] : 'iso-8859-1').decode(buf);
    return new DOMParser().parseFromString(html, 'text/html');
  }
  const formRes = doc => doc.querySelector('form[name="ConsultarCargaConsignatarioExibirCargasForm"] input[name="qtdTotalRegistrosPesquisa"]') ? doc.querySelector('form[name="ConsultarCargaConsignatarioExibirCargasForm"]') : null;
  async function lerTodasPaginas(aoAvancar) {
    let doc = document, form = formRes(doc), todos = lerCartoes(doc), voltas = 0;
    while (form && voltas < 60) {
      const f = campos(form); const total = +f.qtdTotalRegistrosPesquisa || 0, fim = +f.seqRegistroFinal || 0;
      if (!total || fim >= total) break;
      aoAvancar && aoAvancar(`Lendo registros ${fim + 1} a ${Math.min(fim + 10, total)} de ${total}…`);
      doc = await proximaPagina(form); form = formRes(doc); todos = todos.concat(lerCartoes(doc)); voltas++;
      await sleep(400);
    }
    const vistos = new Set(); return todos.filter(c => !vistos.has(c.ce) && vistos.add(c.ce));
  }

  // ---------- cruzamento com o Radar e gravação ----------
  const blIgual = (a, b) => { a = norm(a); b = norm(b); return a && b && (a === b || (a.length >= 8 && b.length >= 8 && (a.endsWith(b) || b.endsWith(a)))); };
  async function cruzarEGravar(cnpj, cartoes) {
    const agora = Date.now(), quem = 'Script Siscomex Carga (' + (GM_getValue('radar_email') || '') + ')';
    const procs = (await processosRadar()).filter(p => soDig(p.cnpj) === cnpj && blDe(p));
    const pat = {};
    const writes = [], alertas = [], hist = [], rel = { achadas: [], atualizadas: 0, semCe: [], divergencias: 0, total: cartoes.length };
    for (const p of procs) {
      const c = cartoes.find(x => blIgual(x.bl, blDe(p)));
      const ceRa = ceValida(p.ceMercante);
      const d = { ceConsultadoEm: agora, atualizadoEm: agora, atualizadoPor: quem };
      if (!c) {
        if (!ceRa) { d.ceConsultaResultado = 'BL não encontrado no consignatário'; rel.semCe.push(p.codigo); writes.push(wUpd('ra_processos', p.id, d)); pat[p.id] = d; }
        continue;
      }
      Object.assign(d, { ceSituacao: c.situacao, ceSituacaoEm: c.situacaoEm, ceManifesto: c.manifesto, ceEmbarcacao: [c.imo, c.navio].filter(Boolean).join(' – '), ceTipoBl: c.tipo, ceConsultaResultado: 'encontrado' });
      if (!ceRa) {
        Object.assign(d, { ceMercante: c.ce, ceLocalizadaEm: agora, ceFonte: 'Siscomex Carga', cePendenteSigraweb: true });
        rel.achadas.push({ cod: p.codigo, ce: c.ce, situacao: c.situacao });
        alertas.push({ chave: `ce-${p.codigo}-${c.ce}`, a: { tipo: 'ce', titulo: 'CE Mercante localizada', processo: p.codigo, navio: p.navio || c.navio, detalhe: `CE ${c.ce} · ${c.situacao} (Siscomex Carga, BL ${c.bl})`, gravidade: 'ok' } });
        hist.push({ acao: 'CE Mercante localizada (Siscomex Carga)', processo: p.codigo, detalhe: `${c.ce} · ${c.situacao}` });
      } else if (ceRa !== c.ce) {
        rel.divergencias++;
        alertas.push({ chave: `cediv-${p.codigo}-${c.ce}-${ceRa}`, a: { tipo: 'pendencia', titulo: 'CE diferente entre Siscomex Carga e Radar', processo: p.codigo, navio: p.navio || '', detalhe: `Siscomex Carga ${c.ce} (BL ${c.bl}) × Radar ${ceRa}. Confira.`, gravidade: 'erro' } });
      } else rel.atualizadas++;
      // navio do manifesto diferente do processo (possível transbordo)
      const difImo = c.imo && p.imo && String(p.imo) !== c.imo;
      const difNome = !difImo && !p.imo && c.navio && p.navio && norm(c.navio) !== norm(p.navio) && !norm(c.navio).includes(norm(p.navio)) && !norm(p.navio).includes(norm(c.navio));
      if (difImo || difNome) {
        rel.divergencias++;
        alertas.push({ chave: `navman-${p.codigo}-${c.imo || norm(c.navio)}`, a: { tipo: 'pendencia', titulo: 'Navio do manifesto diferente do processo', processo: p.codigo, navio: p.navio || '', detalhe: `Manifesto ${c.manifesto}: ${c.imo} – ${c.navio} · Processo: ${p.navio || '—'}${p.imo ? ' (IMO ' + p.imo + ')' : ''}. Possível transbordo.`, gravidade: 'atencao' } });
      }
      writes.push(wUpd('ra_processos', p.id, d)); pat[p.id] = d;
    }
    if (alertas.length) {
      const ids = alertas.map(x => norm(x.chave).slice(0, 300));
      const ja = await lerDocs(ids.map(i => nome('ra_alertas', i)));
      alertas.forEach((x, i) => { if (!ja[nome('ra_alertas', ids[i])]) writes.push(wNovo('ra_alertas', ids[i], { ...x.a, requerAprovacao: false, aprovado: null, aplicado: false, status: 'novo', criadoEm: agora, de: null, para: null, fonte: 'Siscomex Carga' })); });
    }
    hist.forEach(h => writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', ...h, em: agora })));
    writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'consultou o Siscomex Carga', processo: '', detalhe: `CNPJ ${cnpjFmt(cnpj)} · ${cartoes.length} CE lidas · ${rel.achadas.length} CE novas · ${rel.semCe.length} sem CE`, em: agora }));
    await gravar(writes);
    atualizarCache(pat);
    return rel;
  }

  // ---------- interface ----------
  const css = `#rnsc{position:fixed;right:14px;bottom:14px;z-index:99999;font:14px/1.45 system-ui,Segoe UI,sans-serif;color:#0a2540}
  #rnsc .bt{background:#0a2540;color:#fff;border:0;border-radius:22px;padding:10px 16px;font-weight:600;cursor:pointer;box-shadow:0 6px 18px #0a254040}
  #rnsc .pn{display:none;position:absolute;right:0;bottom:52px;width:400px;max-height:72vh;overflow:auto;background:#fff;border:1px solid #d5dfea;border-radius:12px;padding:14px;box-shadow:0 18px 40px #0a254033}
  #rnsc.open .pn{display:block}#rnsc h3{margin:0 0 6px;font-size:16px}#rnsc .nt{color:#5b6b7d;font-size:12.5px;margin:4px 0}
  #rnsc .b{background:#1769c2;color:#fff;border:0;border-radius:8px;padding:9px 12px;font-weight:600;cursor:pointer;width:100%;margin-top:8px;font-size:14px}
  #rnsc .b2{background:#eef3f8;color:#0a2540;width:auto;padding:5px 9px;margin:0;font-size:12.5px}
  #rnsc input{width:100%;box-sizing:border-box;padding:8px;border:1px solid #c9d5e2;border-radius:8px;margin-top:6px;font-size:14px}
  #rnsc .ok{color:#137a3a;font-weight:600}#rnsc .er{color:#b42318;font-weight:600}#rnsc .at{color:#b45309;font-weight:600}
  #rnsc ul{padding-left:18px;margin:6px 0}#rnsc li{margin:2px 0}#rnsc .big{font-size:15px;font-weight:700;margin:6px 0}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const box = document.createElement('div'); box.id = 'rnsc';
  box.innerHTML = '<div class="pn" id="rnsc-pn"></div><button class="bt" id="rnsc-bt">🔎 CE → Radar</button>';
  document.body.appendChild(box);
  const pn = box.querySelector('#rnsc-pn');
  box.querySelector('#rnsc-bt').onclick = () => { box.classList.toggle('open'); if (box.classList.contains('open')) tela(); };
  const formConsulta = () => document.querySelector('form[name="ConsultarCargaConsignatarioExibirCargasForm"] input[name="cnpjCpf"][type="text"]');
  const prog = t => { const r = pn.querySelector('#rnsc-res'); if (r) r.innerHTML = `<p class="nt">${esc(t)}</p>`; };

  async function tela(msg) {
    if (!GM_getValue('radar_refresh')) {
      pn.innerHTML = `<h3>Entrar no Radar Navio/CE Mercante</h3><p class="nt">Use o mesmo login do Radar. A senha não fica guardada.</p>
      <input id="rnsc-em" type="email" placeholder="E-mail" value="${esc(GM_getValue('radar_email') || '')}"><input id="rnsc-pw" type="password" placeholder="Senha">
      <button class="b" id="rnsc-ent">Entrar</button><p class="er">${esc(msg || '')}</p>`;
      pn.querySelector('#rnsc-ent').onclick = async () => { try { await entrar(pn.querySelector('#rnsc-em').value.trim(), pn.querySelector('#rnsc-pw').value); tela(); } catch (e) { tela('E-mail ou senha inválidos.'); } };
      return;
    }
    pn.innerHTML = `<h3>CE Mercante → Radar</h3><div id="rnsc-res"><p class="nt">Carregando a fila do Radar…</p></div>`;
    try {
      const fila = montarFila(await processosRadar());
      const nProc = fila.reduce((s, g) => s + g.procs.length, 0);
      const atual = GM_getValue('sc_atual');
      let html = msg || '';
      html += fila.length
        ? `<p class="big">CE a consultar hoje: ${fila.length} importador(es) · ${nProc} processo(s)</p>
           <button class="b" id="rnsc-prox">Próximo importador ▶</button>
           <ul>${fila.slice(0, 12).map(g => `<li><b>${esc(g.importador || cnpjFmt(g.cnpj))}</b> — ${g.procs.length} proc.: ${esc(g.procs.map(p => p.codigo).join(', '))}</li>`).join('')}</ul>`
        : '<p class="big ok">Tudo consultado hoje ✓</p><p class="nt">Nenhum processo com BL e sem CE chegando nos próximos ' + DIAS_CHEGADA + ' dias.</p>';
      const pul = Object.entries(pulados());
      if (pul.length) html += `<p class="nt">Fora da fila (sem autorização no Siscomex Carga para o seu usuário): ${pul.map(([c, x]) => esc(x.importador || cnpjFmt(c))).join(', ')} · <a href="#" id="rnsc-limp">voltar todos para a fila</a></p>`;
      html += `<p class="nt">Conectado como ${esc(GM_getValue('radar_email') || '')} · <a href="${RADAR_URL}" target="_blank" rel="noopener">Abrir o Radar</a> · <a href="#" id="rnsc-atu">Atualizar fila</a> · <a href="#" id="rnsc-sair">Sair</a></p>`;
      pn.querySelector('#rnsc-res').innerHTML = html;
      const bp = pn.querySelector('#rnsc-prox'); if (bp) bp.onclick = () => proximo(fila[0]);
      const lp = pn.querySelector('#rnsc-limp'); if (lp) lp.onclick = e => { e.preventDefault(); GM_deleteValue('sc_pular'); tela(); };
      pn.querySelector('#rnsc-atu').onclick = e => { e.preventDefault(); GM_deleteValue('sc_cache'); tela(); };
      pn.querySelector('#rnsc-sair').onclick = e => { e.preventDefault(); GM_deleteValue('radar_refresh'); idToken = null; tela(); };
      if (atual && !fila.find(g => g.cnpj === atual.cnpj)) GM_deleteValue('sc_atual');
    } catch (e) { tratarErro(e); }
  }
  function proximo(g) {
    const per = periodo(g);
    GM_setValue('sc_atual', { cnpj: g.cnpj, importador: g.importador, de: per.de, ate: per.ate, em: Date.now() });
    if (!formConsulta()) { location.href = URL_FORM; return; }
    preencher();
  }
  function preencher() {
    const a = GM_getValue('sc_atual'); const inp = formConsulta();
    if (!a || !inp || Date.now() - a.em > 20 * 60000) return false;
    const f = inp.form;
    f.querySelector('input[name="dtInicial"]').value = a.de;
    f.querySelector('input[name="dtFinal"]').value = a.ate;
    inp.value = a.cnpj;
    const ord = f.querySelector('input[name="crgOrdem"]'); if (ord && ord.checked) ord.click();
    box.classList.add('open');
    pn.innerHTML = `<h3>CE Mercante → Radar</h3><p class="big">${esc(a.importador || cnpjFmt(a.cnpj))}</p>
      <p class="nt">CNPJ ${esc(cnpjFmt(a.cnpj))} · período ${esc(a.de)} a ${esc(a.ate)} — já preenchidos.</p>
      <p class="at">Agora resolva o captcha ("Sou humano") e clique em Consultar.</p>
      <p class="nt">O resto é comigo: leio todas as páginas e gravo as CE no Radar.</p><div id="rnsc-res"></div>`;
    const cap = document.querySelector('.h-captcha, iframe[src*="hcaptcha"]'); if (cap && cap.scrollIntoView) cap.scrollIntoView({ block: 'center' });
    return true;
  }
  async function processarResultado() {
    const form = formRes(document); if (!form) return;
    const f = campos(form); const cnpj = soDig(f.cnpjCpf);
    const chave = cnpj + '|' + f.registroBaseCopia + '|' + f.seqRegistroInicial;
    if (+f.seqRegistroInicial !== 1 || GM_getValue('sc_ultimo') === chave + '|' + hoje()) return;   // só a partir da 1ª página, uma vez
    if (!GM_getValue('radar_refresh')) { box.classList.add('open'); tela('<p class="at">Entre no Radar para eu gravar as CE desta consulta e recarregue a página.</p>'); return; }
    GM_setValue('sc_ultimo', chave + '|' + hoje());
    box.classList.add('open');
    pn.innerHTML = `<h3>CE Mercante → Radar</h3><div id="rnsc-res"><p class="nt">Lendo o resultado…</p></div>`;
    try {
      const cartoes = await lerTodasPaginas(prog);
      prog('Cruzando com os BLs do Radar…');
      const r = await cruzarEGravar(cnpj, cartoes);
      GM_deleteValue('sc_atual');
      const res = `<p class="ok">✓ ${esc(cnpjFmt(cnpj))}: ${r.total} CE lidas no Siscomex Carga</p>
        ${r.achadas.length ? `<p><b>${r.achadas.length} CE nova(s) no Radar:</b></p><ul>${r.achadas.map(x => `<li>${esc(x.cod)} — <b>${esc(x.ce)}</b> · ${esc(x.situacao)}</li>`).join('')}</ul>` : '<p class="nt">Nenhuma CE nova para este importador.</p>'}
        ${r.semCe.length ? `<p class="at">Ainda sem CE (BL não aparece neste consignatário): ${esc(r.semCe.join(', '))}</p><p class="nt">Pode estar à ordem, em outro CNPJ ou ainda não manifestado. Volta para a fila amanhã.</p>` : ''}
        ${r.divergencias ? `<p class="er">${r.divergencias} divergência(s) enviadas para Pendências no Radar.</p>` : ''}
        ${r.atualizadas ? `<p class="nt">${r.atualizadas} CE já conhecidas tiveram a situação atualizada.</p>` : ''}`;
      await tela(res);
    } catch (e) { GM_deleteValue('sc_ultimo'); tratarErro(e); }
  }
  function tratarErro(e) {
    if (e && e.message === 'LOGIN') { tela('Faça login no Radar de novo.'); return; }
    const s = e && e.status; const r = pn.querySelector('#rnsc-res') || pn;
    r.innerHTML = `<p class="er">Erro ${esc(s || '')}: ${s === 403 ? 'seu usuário não tem permissão de edição no Radar.' : s === 429 ? 'cota diária gratuita do Firebase esgotada; tente depois das 5h.' : 'não consegui concluir. Tente de novo.'}</p>`;
  }

  // "Usuário não autorizado para esta transação": pula este CNPJ e já preenche o próximo
  async function naoAutorizado() {
    const a = GM_getValue('sc_atual'); if (!a) return false;
    pular(a); GM_deleteValue('sc_atual');
    box.classList.add('open');
    const aviso = `<p class="at">⏭ ${esc(a.importador || cnpjFmt(a.cnpj))} pulado: o Siscomex Carga não autoriza o seu usuário a consultar este CNPJ.</p>`;
    try {
      const fila = montarFila(await processosRadar());
      if (fila.length) { proximo(fila[0]); const r = pn.querySelector('#rnsc-res'); if (r) r.insertAdjacentHTML('beforebegin', aviso); }
      else tela(aviso);
    } catch (e) { tela(aviso); }
    return true;
  }
  // "Não foi encontrado registro com o critério informado": consulta válida, nenhuma CE neste CNPJ/período
  async function semRegistro() {
    const a = GM_getValue('sc_atual'); if (!a) return;
    GM_deleteValue('sc_atual'); box.classList.add('open');
    let aviso;
    try {
      const agora = Date.now(), quem = 'Script Siscomex Carga (' + (GM_getValue('radar_email') || '') + ')';
      const procs = montarFila(await processosRadar()).find(g => g.cnpj === a.cnpj);
      const lista = procs ? procs.procs : [];
      const writes = lista.map(p => wUpd('ra_processos', p.id, { ceConsultadoEm: agora, ceConsultaResultado: 'nenhuma CE neste CNPJ no período ' + a.de + ' a ' + a.ate, atualizadoEm: agora, atualizadoPor: quem }));
      writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'consultou o Siscomex Carga', processo: '', detalhe: `CNPJ ${cnpjFmt(a.cnpj)} · nenhuma CE no período ${a.de} a ${a.ate}`, em: agora }));
      await gravar(writes); atualizarCache(Object.fromEntries(lista.map(p => [p.id, { ceConsultadoEm: agora }])));
      aviso = `<p class="at">○ ${esc(a.importador || cnpjFmt(a.cnpj))}: nenhuma CE neste CNPJ no período. ${lista.length ? esc(lista.map(p => p.codigo).join(', ')) + ' volta(m) para a fila amanhã.' : ''}</p><p class="nt">Pode ainda não estar manifestado, estar à ordem ou em outro CNPJ (filial/matriz).</p>`;
      const fila = montarFila(await processosRadar());
      if (fila.length) { proximo(fila[0]); const r = pn.querySelector('#rnsc-res'); if (r) r.insertAdjacentHTML('beforebegin', aviso); }
      else tela(aviso);
    } catch (e) { GM_setValue('sc_atual', a); tratarErro(e); }
  }
  const textoSemRegistro = () => /n[aã]o foi encontrado registro com o crit[eé]rio informado/i.test(document.body.innerText || document.body.textContent || '');
  const textoNaoAutorizado = () => /n[aã]o autorizado para esta transa[cç][aã]o/i.test(document.body.innerText || document.body.textContent || '');

  // ---------- início ----------
  if (formRes(document)) processarResultado();
  else if (formConsulta() && textoNaoAutorizado() && GM_getValue('sc_atual')) naoAutorizado();
  else if (formConsulta() && textoSemRegistro() && GM_getValue('sc_atual')) semRegistro();
  else if (formConsulta() && GM_getValue('sc_atual')) preencher();
})();
