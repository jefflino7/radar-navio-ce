// ==UserScript==
// @name         Robô Situação da Carga – Portal Único (Aduana)
// @namespace    aduana.jl
// @version      1.0
// @description  Consulta no Portal Único (CCT) a Situação Atual da carga dos processos aéreos em andamento (lista do Robô Consultar CCT): recepcionada, local, bloqueio, PG FRETE, divergência. Grava no Radar e avisa por e-mail quando a situação muda. Carga Entregue sai do acompanhamento. Usa a sua sessão do Portal (certificado); não usa créditos do Claude.
// @author       Jeferson Lino
// @match        https://portalunico.siscomex.gov.br/ccta/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/portalunico-situacao-carga.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/portalunico-situacao-carga.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const FB_KEY = 'AIzaSyCQ2cAMlUIt2c6Re9UZyI8KWBCca8FL9Hc';
  const FB_PROJ = 'aduana-radar-navio';
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const BACK = '/ccta-backend/api';
  const KEY = 'situacaoCargaPU_v1';
  const LOCK = 'situacaoCargaPU_lock';
  const INTERVALO_MIN = 60;            // uma volta por hora, das 7h às 19h
  const HORA_INI = 7, HORA_FIM = 19;

  const padrao = () => ({ auto: true, ultima: '', ultimaMsg: '', log: [] });
  let S; try { S = Object.assign(padrao(), JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) { S = padrao(); }
  const salvar = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { } };
  const dorme = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const p2 = n => String(n).padStart(2, '0');
  const curto = v => { const d = new Date(v); return isNaN(d) ? '' : `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
  const idAuto = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), b => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');

  // =====================================================================
  // 1) APRENDE a busca do Portal: na primeira consulta que você fizer em
  //    "Gerenciar Cargas", o script guarda o endereço da busca pelo HAWB e
  //    onde fica o número interno da carga na resposta. Nada sai do navegador.
  // =====================================================================
  let ultimaBusca = null;   // { hawb, url, json }
  const RX_BUSCA = /\/ccta-backend\/api\/(.+?)\/([A-Za-z0-9-]{5,})\?situacao=([A-Z])/;
  const RX_DET = /\/ccta-backend\/api\/carga\/(\d+)\/detalhe/;
  function acharCaminho(obj, alvo, cam = []) {          // caminho até o valor == id da carga
    if (obj == null) return null;
    if (typeof obj !== 'object') return String(obj) === String(alvo) ? cam : null;
    for (const k of Object.keys(obj)) {
      const r = acharCaminho(obj[k], alvo, cam.concat(Array.isArray(obj) ? 0 : k));
      if (r) return r;
    }
    return null;
  }
  function observar(url, texto) {
    try {
      const u = String(url);
      const mb = u.match(RX_BUSCA);
      if (mb && !/detalhe/.test(u)) { ultimaBusca = { hawb: mb[2], url: u, json: JSON.parse(texto) }; return; }
      const md = u.match(RX_DET);
      if (md && ultimaBusca) {
        const cam = acharCaminho(ultimaBusca.json, md[1]);
        const pos = ultimaBusca.url.indexOf(ultimaBusca.hawb);
        const base = ultimaBusca.url.replace(/^https?:\/\/[^/]+/, '');
        const tpl = base.slice(0, base.indexOf(ultimaBusca.hawb)) + '{HAWB}' + base.slice(base.indexOf(ultimaBusca.hawb) + ultimaBusca.hawb.length);
        if (cam && pos >= 0) {
          GM_setValue('pu_busca', JSON.stringify({ tpl, caminho: cam, em: Date.now() }));
          msg('Aprendi a busca do Portal. Já posso consultar sozinho.');
          desenhar();
        }
        ultimaBusca = null;
      }
    } catch (e) { }
  }
  (function ganchoXHR() {
    const X = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
    if (!X || X.__aduanaPU) return;
    X.__aduanaPU = true;
    const open = X.open;
    X.open = function (m, u) { this.__puUrl = u; this.addEventListener('load', () => { if (this.status === 200 && typeof this.responseText === 'string') observar(this.__puUrl, this.responseText); }); return open.apply(this, arguments); };
  })();
  const busca = () => { try { return JSON.parse(GM_getValue('pu_busca') || 'null'); } catch (e) { return null; } };

  // =====================================================================
  // 2) Consultas ao Portal com a SUA sessão (cookie do certificado + X-CSRF-Token)
  // =====================================================================
  function portal(caminho) {
    return new Promise((ok, no) => {
      const x = new W.XMLHttpRequest();
      x.open('GET', caminho);
      x.setRequestHeader('Accept', 'application/json, text/plain, */*');
      const c = W.localStorage.getItem('pcmx-csrf'); if (c) x.setRequestHeader('X-CSRF-Token', c);
      x.onload = () => {
        let j = null; try { j = JSON.parse(x.responseText); } catch (e) { }
        if (x.status === 401 || x.status === 403) return no({ sessao: true, status: x.status });
        x.status >= 200 && x.status < 300 ? ok(j) : no({ status: x.status, body: j });
      };
      x.onerror = () => no({ status: 0 });
      x.send();
    });
  }
  async function idDaCarga(hawb) {
    const b = busca(); if (!b) throw new Error('APRENDER');
    let j;
    try { j = await portal(b.tpl.replace('{HAWB}', encodeURIComponent(hawb))); }
    catch (e) { if (e.status === 404 || e.status === 422 || e.status === 400) return null; throw e; }
    let v = j; for (const k of b.caminho) { if (v == null) break; v = Array.isArray(v) ? v[0] : v[k]; }
    return v == null || v === '' ? null : v;
  }

  // Situação Atual da carga a partir de /carga/{id}/detalhe (mesmos dados da aba "Situação Atual")
  function situacaoDe(d) {
    const sit = (d && d.situacao) || {};
    const est = (sit.estoques || []).slice().sort((a, b) => String(b.dataHoraSituacao || '').localeCompare(String(a.dataHoraSituacao || '')))[0];
    const info = (((d || {}).informacaoGeral || {}).dadosConhecimento || {}).info || {};
    const blq = (d && d.bloqueado) || null;
    const bloqueado = !!(blq && /BLOQ/i.test((blq.enumeracao || '') + ' ' + (blq.valor || '')) && !/SEM_BLOQ|DESBLOQ|NAO_BLOQ|N[ÃA]O BLOQ|SEM BLOQ/i.test((blq.enumeracao || '') + ' ' + (blq.valor || '')));
    const frete = (((d || {}).informacaoGeral || {}).frete) || {};
    const saidas = sit.documentosSaida || [];
    let situacao = est && est.situacao ? est.situacao.valor : 'Aguardando recepção';
    if (saidas.length && !/entreg/i.test(situacao)) situacao = situacao || 'Entregue';
    const partida = (((d || {}).partidas || {}).internacionais || [])[0] || {};
    return {
      situacao,
      carregamento: est && est.situacaoCarregamento ? est.situacaoCarregamento.valor : '',
      local: (info.aeroportoDestino && info.aeroportoDestino.descricao) || (est && est.detalhe && est.detalhe.ra ? est.detalhe.ra.valor : ''),
      quando: est ? curto(est.dataHoraSituacao) : (partida.dataChegadaReal ? 'voo chegou ' + curto(partida.dataChegadaReal) : ''),
      bloqueado,
      pgFrete: String(frete.pendenciaPagamento || '').toUpperCase() === 'S',
      divergencia: !!(est && (est.divergencias || []).length),
      entregue: /entreg/i.test(situacao) || saidas.length > 0
    };
  }
  const chaveSit = s => s ? [s.situacao, s.bloqueado ? 'B' : '', s.divergencia ? 'D' : ''].join('|') : '';
  const textoSit = s => s ? s.situacao + (s.bloqueado ? ' · bloqueado' : '') + (s.divergencia ? ' · divergência' : '') : '';

  // =====================================================================
  // 3) Radar (Firebase) — login próprio deste script (guarda só o token de renovação)
  // =====================================================================
  function gm(method, url, body, headers = {}) {
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method, url, headers: { 'Content-Type': 'application/json', ...headers },
      data: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      onload: r => { let j = null; try { j = JSON.parse(r.responseText || 'null'); } catch (e) { } r.status >= 200 && r.status < 300 ? ok(j) : no({ status: r.status, body: j }); },
      onerror: e => no({ status: 0, body: e })
    }));
  }
  let idToken = null, idTokenExp = 0;
  async function token() {
    if (idToken && Date.now() < idTokenExp - 60000) return idToken;
    const rt = GM_getValue('radar_refresh'); if (!rt) throw new Error('LOGIN');
    const r = await gm('POST', `https://securetoken.googleapis.com/v1/token?key=${FB_KEY}`,
      `grant_type=refresh_token&refresh_token=${encodeURIComponent(rt)}`, { 'Content-Type': 'application/x-www-form-urlencoded' })
      .catch(() => { GM_deleteValue('radar_refresh'); throw new Error('LOGIN'); });
    idToken = r.id_token; idTokenExp = Date.now() + (+r.expires_in) * 1000; GM_setValue('radar_refresh', r.refresh_token);
    return idToken;
  }
  async function entrar(email, senha) {
    const r = await gm('POST', `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_KEY}`, { email, password: senha, returnSecureToken: true });
    idToken = r.idToken; idTokenExp = Date.now() + (+r.expiresIn) * 1000;
    GM_setValue('radar_refresh', r.refreshToken); GM_setValue('radar_email', r.email);
  }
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
    if ('arrayValue' in f) return (f.arrayValue.values || []).map(fromFS);
    if ('mapValue' in f) return Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, fromFS(x)]));
    return null;
  };
  const nome = (col, id) => `projects/${FB_PROJ}/databases/(default)/documents/${col}/${id}`;
  const campos = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, toFS(v)]));
  const wUpd = (col, id, o) => ({ update: { name: nome(col, id), fields: campos(o) }, updateMask: { fieldPaths: Object.keys(o) } });
  const wNovo = (col, id, o) => ({ update: { name: nome(col, id), fields: campos(o) } });
  async function gravar(writes) {
    for (let i = 0; i < writes.length; i += 400) await gm('POST', `${FS}:commit`, { writes: writes.slice(i, i + 400) }, { Authorization: 'Bearer ' + await token() });
  }
  async function aereoAtivos() {
    const r = await gm('POST', `${FS}:runQuery`, {
      structuredQuery: { from: [{ collectionId: 'ra_aereo' }], where: { fieldFilter: { field: { fieldPath: 'ativo' }, op: 'EQUAL', value: { booleanValue: true } } }, limit: 300 }
    }, { Authorization: 'Bearer ' + await token() });
    return (r || []).filter(x => x.document).map(x => Object.assign({ _id: x.document.name.split('/').pop() }, Object.fromEntries(Object.entries(x.document.fields || {}).map(([k, v]) => [k, fromFS(v)]))));
  }

  // =====================================================================
  // 4) Volta: consulta cada HAWB, grava a situação e avisa as mudanças
  // =====================================================================
  let rodando = false;
  const ABA = Math.random().toString(36).slice(2);
  function trava() {
    try { const l = JSON.parse(localStorage.getItem(LOCK) || 'null'); if (l && l.ate > Date.now() && l.aba !== ABA) return false;
      localStorage.setItem(LOCK, JSON.stringify({ aba: ABA, ate: Date.now() + 120000 })); return true; } catch (e) { return true; }
  }
  async function volta() {
    if (rodando) return;
    if (!GM_getValue('radar_refresh')) { msg('Entre no Radar (abaixo) para o robô começar.'); return; }
    if (!busca()) { msg('Falta 1 passo: faça uma consulta qualquer em Gerenciar Cargas e abra a carga. Eu aprendo a busca com ela.'); return; }
    if (!trava()) { msg('Outra aba do Portal já está consultando.'); return; }
    rodando = true; desenhar();
    const mudancas = [], writes = [], agora = Date.now();
    let n = 0, erros = 0, sem = 0;
    try {
      const lista = await aereoAtivos();
      for (const p of lista) {
        trava();
        msg(`Consultando ${p.codigo || ''} · ${p.docCarga} (${++n}/${lista.length})…`);
        try {
          let id = p.cargaId && p.cargaHawb === p.docCarga ? p.cargaId : null;
          if (!id) id = await idDaCarga(p.docCarga);
          if (!id) { sem++; writes.push(wUpd('ra_aereo', p._id, { sitConsultadoEm: agora, sitObs: 'HAWB não encontrado no Portal' })); await dorme(1200); continue; }
          const s = situacaoDe(await portal(`${BACK}/carga/${id}/detalhe`));
          const upd = { cargaId: String(id), cargaHawb: p.docCarga, sit: s, sitConsultadoEm: agora, sitObs: '' };
          if (chaveSit(s) !== chaveSit(p.sit)) {
            upd.sitMudouEm = agora;
            if (p.sit && p.sit.situacao && !s.entregue)
              mudancas.push({ id: p.idSigra || p._id, codigo: p.codigo || '', importador: p.importador || '', docCarga: p.docCarga, sitAntes: textoSit(p.sit), sit: s });
          }
          if (s.entregue) { upd.ativo = false; upd.saiu = 'Carga entregue'; }
          writes.push(wUpd('ra_aereo', p._id, upd));
        } catch (e) {
          if (e && e.sessao) { msg('A sessão do Portal caiu. Entre de novo com o certificado; o robô continua sozinho depois.'); break; }
          if (e && e.message === 'APRENDER') { GM_deleteValue('pu_busca'); msg('Preciso reaprender a busca: faça uma consulta em Gerenciar Cargas.'); break; }
          erros++;
        }
        await dorme(1200);
      }
      if (writes.length) await gravar(writes);
      if (mudancas.length) {
        const d = new Date();
        await gravar([wNovo('ra_email_fila', idAuto(), { tipo: 'cct-aereo', origem: 'portal-unico', enviado: false, data: d.toLocaleDateString('pt-BR'), rodada: `${p2(d.getHours())}:${p2(d.getMinutes())}`,
          chegadas: [], presencas: [], atencao: [], mudancas, criadoEm: Date.now(), criadoPor: GM_getValue('radar_email') || '' })]);
      }
      S.ultima = new Date().toISOString();
      S.ultimaMsg = `${n} consultados · ${mudancas.length} mudança(s) de situação` + (sem ? ` · ${sem} HAWB não achado(s)` : '') + (erros ? ` · ${erros} erro(s)` : '');
      salvar(); msg('Volta concluída: ' + S.ultimaMsg + (mudancas.length ? '. E-mail na fila (sai em até 1 hora).' : '.'));
    } catch (e) {
      msg(e && e.message === 'LOGIN' ? 'Entre no Radar (abaixo).' : 'Erro: ' + ((e && (e.message || e.status)) || e));
    } finally {
      rodando = false; try { localStorage.removeItem(LOCK); } catch (e) { } desenhar();
    }
  }
  setInterval(() => {
    if (!S.auto || rodando) return;
    const h = new Date().getHours();
    if (h < HORA_INI || h >= HORA_FIM) return;
    if (S.ultima && Date.now() - Date.parse(S.ultima) < INTERVALO_MIN * 60000) return;
    volta();
  }, 60000);

  // =====================================================================
  // 5) Painel pequeno no canto da tela do Portal
  // =====================================================================
  let box;
  function msg(t) { const e = box && box.querySelector('#pu-msg'); if (e) e.textContent = t; }
  function desenhar() {
    if (!box) return;
    const b = busca();
    box.querySelector('#pu-estado').innerHTML =
      (b ? '<span style="color:#137a3a">✓ Busca aprendida</span>' : '<span style="color:#b45309">Faça 1 consulta em Gerenciar Cargas para eu aprender a busca</span>') +
      '<br>Última volta: ' + (S.ultima ? esc(curto(S.ultima) + ' · ' + S.ultimaMsg) : '—');
    box.querySelector('#pu-ir').disabled = rodando;
    box.querySelector('#pu-auto').checked = !!S.auto;
  }
  function telaRadar(erro) {
    const d = box.querySelector('#pu-radar');
    if (GM_getValue('radar_refresh')) {
      d.innerHTML = '<span style="color:#137a3a">✓ Radar: ' + esc(GM_getValue('radar_email') || '') + '</span> · <a href="#" id="pu-sair">sair</a>';
      d.querySelector('#pu-sair').onclick = ev => { ev.preventDefault(); GM_deleteValue('radar_refresh'); telaRadar(); };
      return;
    }
    d.innerHTML = '<div style="margin-bottom:4px">Entre com o login do Radar Navio/CE:</div>' +
      '<input id="pu-em" type="email" placeholder="E-mail" style="width:100%;margin-bottom:4px" value="' + esc(GM_getValue('radar_email') || '') + '">' +
      '<input id="pu-pw" type="password" placeholder="Senha" style="width:100%;margin-bottom:4px">' +
      '<button id="pu-ent">Entrar</button> <span style="color:#b42318">' + esc(erro || '') + '</span>';
    d.querySelector('#pu-ent').onclick = async () => { try { await entrar(d.querySelector('#pu-em').value.trim(), d.querySelector('#pu-pw').value); telaRadar(); } catch (e) { telaRadar('E-mail ou senha inválidos.'); } };
  }
  function montar() {
    if (box || !document.body) return;
    box = document.createElement('div');
    box.id = 'pu-situacao-carga';
    box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:99999;width:300px;background:#fff;border:1px solid #b7d3f0;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:12px Segoe UI,Arial,sans-serif;color:#1f2937';
    box.innerHTML =
      '<div id="pu-top" style="background:#1769c2;color:#fff;padding:6px 10px;border-radius:10px 10px 0 0;display:flex;justify-content:space-between;cursor:pointer"><b>📦 Situação da Carga (aéreo)</b><span id="pu-min">–</span></div>' +
      '<div id="pu-corpo" style="padding:8px 10px;display:grid;gap:6px">' +
      '<div id="pu-estado"></div><div id="pu-msg" style="color:#555;min-height:16px"></div>' +
      '<div style="display:flex;gap:6px;align-items:center"><button id="pu-ir">Consultar agora</button>' +
      '<label style="display:flex;gap:4px;align-items:center"><input id="pu-auto" type="checkbox"> Automático (1×/hora, 7h–19h)</label></div>' +
      '<div id="pu-radar" style="border-top:1px solid #eee;padding-top:6px"></div>' +
      '<div style="color:#777">Deixe esta aba do Portal aberta e logada. Não usa créditos do Claude.</div></div>';
    document.body.appendChild(box);
    const q = s => box.querySelector(s);
    const mini = () => localStorage.getItem('pu-mini') === '1';
    const aplicar = () => { q('#pu-corpo').style.display = mini() ? 'none' : 'grid'; q('#pu-min').textContent = mini() ? '+' : '–'; };
    q('#pu-top').onclick = () => { localStorage.setItem('pu-mini', mini() ? '0' : '1'); aplicar(); };
    q('#pu-ir').onclick = () => volta();
    q('#pu-auto').onchange = e => { S.auto = e.target.checked; salvar(); };
    aplicar(); telaRadar(); desenhar();
  }
  const espera = setInterval(() => { if (document.body) { clearInterval(espera); montar(); } }, 1000);

  // para testes (node): expõe as funções puras
  try { if (typeof module !== 'undefined') module.exports = { situacaoDe, acharCaminho, chaveSit, observar, busca }; } catch (e) { }
})();
