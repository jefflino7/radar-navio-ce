// ==UserScript==
// @name         Semafórico ⇄ Radar Navio/CE Mercante
// @namespace    https://jefflino7.github.io/radar-navio-ce/
// @version      1.4.0
// @description  Com o Semafórico aberto e logado, lê Esperadas, Previsão de Entrada, Chegada na Barra e Atracadas, cruza pelo IMO com os processos do Radar e atualiza barra, atracação e previsão. Mostra quantos acessos restam no mês.
// @author       Jefferson Lino
// @match        http://sistema.semaforico.com.br/Semaforico/*
// @match        https://sistema.semaforico.com.br/Semaforico/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @connect      jefflino7.github.io
// @run-at       document-idle
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/semaforico-radar-navio-ce.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/semaforico-radar-navio-ce.user.js
// ==/UserScript==

(function () {
  'use strict';
  if (/Login\.aspx/i.test(location.pathname)) return;   // o login é feito por você (o Chrome pode lembrar a senha)

  const FB_KEY = 'AIzaSyCQ2cAMlUIt2c6Re9UZyI8KWBCca8FL9Hc';
  const FB_PROJ = 'aduana-radar-navio';
  // banco trocado (projeto Firebase novo): o login antigo não vale mais, pede de novo
  if (GM_getValue('radar_proj') !== FB_PROJ) { GM_deleteValue('radar_refresh'); GM_setValue('radar_proj', FB_PROJ); }
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const CADASTRO = 'https://jefflino7.github.io/radar-navio-ce/dados/navios.json';
  const RADAR_URL = 'https://jefflino7.github.io/radar-navio-ce/';
  const BASE = '/Semaforico/Consultas/';
  const INTERVALO_AUTO_MIN = 60;
  const DIF_ETA_MS = 12 * 3600e3;   // diferença que gera alerta de previsão

  // ---------- utilidades ----------
  const norm = s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]/g, '');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = t => t ? new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const dataBR = (d, h) => { const m = String(d || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (!m) return null; const k = String(h || '').match(/(\d{1,2}):(\d{2})/); return new Date(+m[3], m[2] - 1, +m[1], k ? +k[1] : 12, k ? +k[2] : 0).getTime(); };
  const idAuto = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), b => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
  function lev(a, b) { if (Math.abs(a.length - b.length) > 2) return 9; let p = [...Array(b.length + 1).keys()]; for (let i = 1; i <= a.length; i++) { const c = [i]; for (let j = 1; j <= b.length; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; } return p[b.length]; }
  const acessos = () => { const m = document.body.innerText.match(/Acesso:\s*(\d+)\s*de\s*(\d+)/i); return m ? { usados: +m[1], total: +m[2] } : null; };

  function gm(method, url, body, headers = {}) {
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method, url, headers: { 'Content-Type': 'application/json', ...headers },
      data: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      onload: r => { let j = null; try { j = JSON.parse(r.responseText || 'null'); } catch (e) { } r.status >= 200 && r.status < 300 ? ok(j) : no({ status: r.status, body: j }); },
      onerror: e => no({ status: 0, body: e })
    }));
  }

  // ---------- login no Radar (mesma conta do painel; guarda só o token de renovação) ----------
  let idToken = null, idTokenExp = 0;
  async function token() {
    if (idToken && Date.now() < idTokenExp - 60000) return idToken;
    const rt = GM_getValue('radar_refresh'); if (!rt) throw new Error('LOGIN');
    const r = await gm('POST', `https://securetoken.googleapis.com/v1/token?key=${FB_KEY}`, `grant_type=refresh_token&refresh_token=${encodeURIComponent(rt)}`, { 'Content-Type': 'application/x-www-form-urlencoded' })
      .catch(() => { GM_deleteValue('radar_refresh'); throw new Error('LOGIN'); });
    idToken = r.id_token; idTokenExp = Date.now() + (+r.expires_in) * 1000; GM_setValue('radar_refresh', r.refresh_token); return idToken;
  }
  async function entrar(email, senha) {
    const r = await gm('POST', `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_KEY}`, { email, password: senha, returnSecureToken: true });
    idToken = r.idToken; idTokenExp = Date.now() + (+r.expiresIn) * 1000; GM_setValue('radar_refresh', r.refreshToken); GM_setValue('radar_email', r.email);
  }

  // ---------- Firestore REST ----------
  const toFS = v => v === null || v === undefined ? { nullValue: null } : typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : Array.isArray(v) ? { arrayValue: { values: v.map(toFS) } } : typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFS(x)])) } } : { stringValue: String(v) };
  const fromFS = f => !f ? null : 'stringValue' in f ? f.stringValue : 'integerValue' in f ? +f.integerValue : 'doubleValue' in f ? f.doubleValue : 'booleanValue' in f ? f.booleanValue : 'nullValue' in f ? null : 'arrayValue' in f ? (f.arrayValue.values || []).map(fromFS) : 'mapValue' in f ? Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, fromFS(x)])) : null;
  const nome = (col, id) => `projects/${FB_PROJ}/databases/(default)/documents/${col}/${id}`;
  const wUpd = (col, id, o) => ({ update: { name: nome(col, id), fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, toFS(v)])) }, updateMask: { fieldPaths: Object.keys(o) } });
  const wNovo = (col, id, o) => ({ update: { name: nome(col, id), fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, toFS(v)])) } });
  async function processosAtivos() {
    const out = []; let pt = '';
    do {
      const r = await gm('GET', `${FS}/ra_processos?pageSize=300${pt ? '&pageToken=' + encodeURIComponent(pt) : ''}`, null, { Authorization: 'Bearer ' + await token() });
      for (const d of (r && r.documents) || []) { const o = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromFS(v)])); o._id = d.name.split('/').pop(); if (!o.encerrado && !o.cancelado) out.push(o); }
      pt = r && r.nextPageToken;
    } while (pt);
    return out;
  }
  async function alertasExistentes(ids) {
    if (!ids.length) return {};
    const r = await gm('POST', `${FS}:batchGet`, { documents: ids.map(i => nome('ra_alertas', i)) }, { Authorization: 'Bearer ' + await token() });
    return Object.fromEntries((r || []).filter(x => x.found).map(x => [x.found.name.split('/').pop(), true]));
  }
  async function gravar(writes) { for (let i = 0; i < writes.length; i += 400) await gm('POST', `${FS}:commit`, { writes: writes.slice(i, i + 400) }, { Authorization: 'Bearer ' + await token() }); }

  // ---------- leitura do Semafórico (sessão já aberta por você) ----------
  const parse = html => new DOMParser().parseFromString(html, 'text/html');
  async function getDoc(pagina) { const r = await fetch(BASE + pagina, { credentials: 'include' }); if (/Login\.aspx/i.test(r.url)) throw new Error('SEMAFORICO_LOGIN'); return parse(await r.text()); }
  async function postPesquisa(pagina, campos) {
    const d0 = await getDoc(pagina); const f = d0.querySelector('form'); const fd = new URLSearchParams();
    for (const e of f.querySelectorAll('input,select')) { if (!e.name || e.type === 'submit' || e.type === 'checkbox') continue; fd.append(e.name, e.value || ''); }
    for (const [k, v] of Object.entries(campos)) fd.set(k, v);
    fd.append('ctl00$MainContent$btnPesquisa', 'Pesquisar');
    const r = await fetch(new URL(f.getAttribute('action'), location.origin + BASE + pagina).href, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: fd });
    if (/Login\.aspx/i.test(r.url)) throw new Error('SEMAFORICO_LOGIN');
    return parse(await r.text());
  }
  function tabela(doc, id) {
    const t = doc.getElementById(id); if (!t) return [];
    const rows = [...t.rows], head = [...rows[0].cells].map(c => norm(c.innerText));
    return rows.slice(1).map(r => { const c = [...r.cells].map(x => x.innerText.trim()); const o = {}; head.forEach((h, i) => { if (h) o[h] = c[i] || ''; }); return o; }).filter(o => o.IMO || o.NAVIO || o.NOMEDONAVIO);
  }
  async function lerSemaforico() {
    const br = d => d.toLocaleDateString('pt-BR');
    const [esp, prev, barra, atr] = await Promise.all([
      postPesquisa('conEmbarcacoesEsperadas.aspx', {}).then(d => tabela(d, 'ctl00_MainContent_gvEsperadas')),
      getDoc('conPrevisaoEntrada.aspx').then(d => tabela(d, 'ctl00_MainContent_gvPrevisaoEntrada')),
      postPesquisa('conChegadaBarra.aspx', { 'ctl00$MainContent$txtDtInicio': br(new Date(Date.now() - 15 * 864e5)), 'ctl00$MainContent$txtDtFinal': br(new Date()) }).then(d => tabela(d, 'ctl00_MainContent_gvChegadaBarra')),
      getDoc('conEmbarcacoesAtracadas.aspx').then(d => tabela(d, 'ctl00_MainContent_gvEmbarcacoesAtracadas'))
    ]);
    const nav = o => (o.NAVIO || o.NOMEDONAVIO || '').toUpperCase();
    return {
      esperadas: esp.map(o => ({ imo: o.IMO, navio: nav(o), bandeira: (o.BANDEIRA || '').toUpperCase(), data: dataBR(o.DATAPREVISTAENTRADA), consignacao: o.CONSIGNACAO, procedencia: o.PROCEDENCIA, barra: o.BARRA })),
      previsao: prev.map(o => ({ imo: o.IMO, navio: nav(o), quando: dataBR(o.DATAPREVISTAENTRADA, o.HORA), confirmado: /^S/i.test(o.CONF || ''), armazem: o.ARMAZEM })),
      barra: barra.map(o => ({ imo: o.IMO, navio: nav(o), quando: dataBR(o.DATABARRA, o.HORA) })),
      atracadas: atr.map(o => ({ imo: o.IMO, navio: nav(o), armazem: o.ARMAZEM, entrada: dataBR(o.DATAENTRADA), fundeio: dataBR(o.DATAFUNDEIOENTRADA, o.HORAFUNDEIOENTRADA), saida: dataBR(o.DATAPREVISAOSAIDA) }))
    };
  }

  // ---------- cadastro de navios (IMO pelo nome) ----------
  let CAD = null;
  async function cadastro() {
    if (CAD) return CAD;
    let base = []; try { base = await gm('GET', CADASTRO) || []; } catch (e) { }
    const m = new Map(base.map(n => [n.imo, n]));
    try {
      const r = await gm('GET', `${FS}/ra_cadastro_navios?pageSize=1000`, null, { Authorization: 'Bearer ' + await token() });
      for (const d of (r && r.documents) || []) { const n = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromFS(v)])); if (n.inativo) m.delete(n.imo); else if (n.imo && n.navio) m.set(n.imo, n); }
    } catch (e) { }
    CAD = [...m.values()]; return CAD;
  }
  function imoPorNome(nomeNavio) {
    const k = norm(nomeNavio); if (!k || !CAD) return '';
    const ex = CAD.find(n => norm(n.navio) === k); if (ex) return ex.imo;
    const c = CAD.filter(n => lev(norm(n.navio), k) <= 2); return c.length === 1 ? c[0].imo : '';
  }
  const acha = (lista, imo, nomeNavio) => lista.filter(x => (imo && x.imo === imo) || (!imo && norm(x.navio) === norm(nomeNavio)));

  // ---------- cruzamento e gravação ----------
  async function sincronizar(prog) {
    const agora = Date.now();
    prog('Lendo o Semafórico…'); const S = await lerSemaforico();
    prog('Lendo os processos do Radar…'); await cadastro(); const procs = await processosAtivos();
    const writes = [], alertas = [], hist = [], rel = { lidos: procs.length, achados: 0, barra: [], atracados: [], difs: [], semNavio: 0 };
    for (const p of procs) {
      if (!p.navio) { rel.semNavio++; continue; }
      const cod = p.codigo || p._id;
      const imo = p.imo || imoPorNome(p.navio);
      // o mesmo navio faz várias viagens: só vale a escala perto do ETA do processo (±15 dias)
      const ref = p.etaAtual || null, JAN = 15 * 864e5;
      const perto = (l, k) => ref ? l.filter(x => x[k] && Math.abs(x[k] - ref) <= JAN).sort((x, y) => Math.abs(x[k] - ref) - Math.abs(y[k] - ref)) : l;
      const e = perto(acha(S.esperadas, imo, p.navio), 'data')[0];
      const pv = perto(acha(S.previsao, imo, p.navio), 'quando')[0];
      const b = perto(acha(S.barra, imo, p.navio), 'quando')[0];
      const a = perto(acha(S.atracadas, imo, p.navio).map(x => ({ ...x, ref: x.entrada || x.fundeio })), 'ref')[0];
      if (!e && !pv && !b && !a) continue;
      rel.achados++;
      const sem = { lidoEm: agora, esperadoEm: e ? e.data : null, consignacao: e ? e.consignacao : '', procedencia: e ? e.procedencia : '',
        previsaoEntrada: pv ? pv.quando : null, previsaoConfirmada: pv ? pv.confirmado : false, armazem: (a && a.armazem) || (pv && pv.armazem) || '',
        chegadaBarra: b ? b.quando : null, atracadoEm: a ? (a.entrada || a.fundeio) : null, previsaoSaida: a ? a.saida : null };
      const upd = { semaforico: sem };
      if (imo && !p.imo) { upd.imo = imo; upd.imoFonte = 'cadastro (script Semafórico)'; }
      if (!p.bandeira && e && e.bandeira) upd.bandeira = e.bandeira;
      if (b && b.quando && !p.chegadaBarra) {
        upd.chegadaBarra = b.quando; rel.barra.push(cod);
        alertas.push({ chave: `barra-${cod}-${b.quando}`, a: { tipo: 'chegada', titulo: 'Navio chegou à barra (Semafórico)', processo: cod, navio: p.navio, detalhe: `Barra ${fmt(b.quando)}`, gravidade: 'ok' } });
        hist.push({ acao: 'chegada à barra (Semafórico)', processo: cod, detalhe: fmt(b.quando) });
      }
      if (a && sem.atracadoEm && !p.atracacao) {
        upd.atracacao = sem.atracadoEm; rel.atracados.push(cod);
        alertas.push({ chave: `atr-${cod}-${sem.atracadoEm}`, a: { tipo: 'chegada', titulo: 'Navio atracado (Semafórico)', processo: cod, navio: p.navio, detalhe: `Armazém ${a.armazem || '—'} · entrada ${fmt(sem.atracadoEm)}`, gravidade: 'ok' } });
        hist.push({ acao: 'atracação (Semafórico)', processo: cod, detalhe: `${fmt(sem.atracadoEm)} · armazém ${a.armazem || '—'}` });
      }
      // previsão: compara com o ETA atual (Porto de Santos / Sigraweb); confirmada no Semafórico vira alerta para aprovação
      const novo = pv && pv.quando;
      if (novo && p.etaAtual && Math.abs(novo - p.etaAtual) >= DIF_ETA_MS && !p.dtChegadaBrasil && !upd.atracacao) {
        rel.difs.push(cod);
        // o Semafórico vale mais que a lista do Porto: vira o ETA do Radar (gravar no Sigraweb continua dependendo da aprovação)
        const hist2 = Array.isArray(p.etaHistorico) ? p.etaHistorico.slice(-29) : [];
        hist2.push({ de: p.etaAtual, para: novo, fonte: 'Semafórico', em: agora });
        Object.assign(upd, { etaAtual: novo, etaFonte: 'Semafórico – previsão de entrada', etaAtualizadoEm: agora, etaHistorico: hist2, alertado48h: false });
        hist.push({ acao: 'ETA alterado (Semafórico)', processo: cod, detalhe: `${fmt(p.etaAtual)} → ${fmt(novo)}` });
        alertas.push({ chave: `eta-sem-${cod}-${novo}`, a: { tipo: 'eta', titulo: pv.confirmado ? 'Semafórico confirmou outra previsão de entrada' : 'Semafórico indica outra previsão de entrada', processo: cod, navio: p.navio, detalhe: `${pv.confirmado ? 'Confirmada' : 'Não confirmada'} · armazém ${pv.armazem || '—'}`, de: p.etaAtual, para: novo, fonte: 'Semafórico – previsão de entrada', requerAprovacao: true, gravidade: 'atencao' } });
      }
      writes.push(wUpd('ra_processos', p._id, upd));
    }
    const ids = alertas.map(x => norm(x.chave).slice(0, 300)), ja = await alertasExistentes(ids);
    alertas.forEach((x, i) => { if (!ja[ids[i]]) writes.push(wNovo('ra_alertas', ids[i], { requerAprovacao: false, aprovado: null, aplicado: false, status: 'novo', criadoEm: agora, de: null, para: null, fonte: 'Semafórico', ...x.a })); });
    const quem = 'Script Semafórico (' + (GM_getValue('radar_email') || '') + ')';
    hist.forEach(h => writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', ...h, em: agora })));
    const ac = acessos();
    writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'sincronizou com o Semafórico', processo: '', detalhe: `${rel.achados} navios encontrados · ${rel.barra.length} na barra · ${rel.atracados.length} atracados${ac ? ` · acessos ${ac.usados}/${ac.total}` : ''}`, acessosUsados: ac ? ac.usados : null, acessosTotal: ac ? ac.total : null, em: agora }));
    prog('Gravando no Radar…'); await gravar(writes);
    GM_setValue('sem_ultima', agora);
    return rel;
  }

  // ---------- interface ----------
  const st = document.createElement('style');
  st.textContent = `#rsem{position:fixed;right:14px;bottom:14px;z-index:99999;font:14px/1.45 system-ui,Segoe UI,sans-serif;color:#0a2540}
  #rsem .bt{background:#0a2540;color:#fff;border:0;border-radius:22px;padding:10px 16px;font-weight:600;cursor:pointer;box-shadow:0 6px 18px #0a254040}
  #rsem .bt b{background:#15803d;border-radius:10px;padding:1px 7px;margin-left:6px;font-size:12px}#rsem .bt b.al{background:#d97706}#rsem .bt b.cr{background:#d92d63}
  #rsem .pn{display:none;position:absolute;right:0;bottom:52px;width:380px;max-height:70vh;overflow:auto;background:#fff;border:1px solid #d5dfea;border-radius:12px;padding:14px;box-shadow:0 18px 40px #0a254033}
  #rsem.open .pn{display:block}#rsem h3{margin:0 0 8px;font-size:16px}#rsem .nt{color:#526a85;font-size:12px}
  #rsem input{width:100%;box-sizing:border-box;margin:4px 0;padding:8px;border:1px solid #bfcddc;border-radius:8px;font-size:14px}
  #rsem .b{background:#0b74c4;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:600;cursor:pointer;margin:6px 6px 0 0}
  #rsem .ok{color:#15803d}#rsem .er{color:#d92d63}#rsem label.ck{display:flex;gap:6px;align-items:center;margin-top:8px;font-size:13px}#rsem label.ck input{width:auto;margin:0}
  #rsem .bar{height:8px;background:#e8eef5;border-radius:9px;overflow:hidden;margin:4px 0}#rsem .bar i{display:block;height:100%}`;
  document.head.appendChild(st);
  const box = document.createElement('div'); box.id = 'rsem';
  document.body.appendChild(box);
  let ultimo = null;
  function botao() {
    const ac = acessos(); const resta = ac ? ac.total - ac.usados : null;
    const cls = resta == null ? '' : resta <= 20 ? 'cr' : resta <= 60 ? 'al' : '';
    return `<div class="pn" id="rsem-pn"></div><button class="bt" id="rsem-bt">⇄ Radar Navio/CE${resta != null ? `<b class="${cls}">${resta} acessos</b>` : ''}</button>`;
  }
  box.innerHTML = botao();
  box.querySelector('#rsem-bt').onclick = () => { box.classList.toggle('open'); tela(); };
  const pn = () => box.querySelector('#rsem-pn');
  function tela(msg) {
    const ac = acessos();
    if (!GM_getValue('radar_refresh')) {
      pn().innerHTML = `<h3>Entrar no Radar Navio/CE</h3><p class="nt">Mesmo e-mail e senha do painel. A senha não fica guardada.</p><input id="rsem-em" type="email" placeholder="E-mail" value="${esc(GM_getValue('radar_email') || '')}"><input id="rsem-pw" type="password" placeholder="Senha"><button class="b" id="rsem-ent">Entrar</button><p class="er">${esc(msg || '')}</p>`;
      pn().querySelector('#rsem-ent').onclick = async () => { try { await entrar(pn().querySelector('#rsem-em').value.trim(), pn().querySelector('#rsem-pw').value); tela(); } catch (e) { tela('E-mail ou senha inválidos.'); } };
      return;
    }
    const pct = ac ? Math.round(ac.usados / ac.total * 100) : 0;
    pn().innerHTML = `<h3>Semafórico → Radar Navio/CE</h3>
      ${ac ? `<p style="margin:0">Acessos do mês: <b>${ac.usados} de ${ac.total}</b> · restam <b>${ac.total - ac.usados}</b></p><div class="bar"><i style="width:${pct}%;background:${pct > 80 ? '#d92d63' : pct > 60 ? '#d97706' : '#15803d'}"></i></div><p class="nt">Pelo que vimos, o acesso conta quando você entra no Semafórico, não a cada consulta. Mantenha esta aba aberta em vez de entrar várias vezes.</p>` : ''}
      <p class="nt">Conectado ao Radar como ${esc(GM_getValue('radar_email') || '')} · última sincronização ${fmt(GM_getValue('sem_ultima'))}</p>
      <button class="b" id="rsem-go">Sincronizar agora</button>
      <label class="ck"><input type="checkbox" id="rsem-auto" ${GM_getValue('sem_auto', false) ? 'checked' : ''}> Robô ligado: sincronizar sozinho a cada ${INTERVALO_AUTO_MIN} min com esta aba aberta (não gasta acessos)</label>
      <div id="rsem-res">${msg || (ultimo ? resumo(ultimo) : '')}</div>
      <p class="nt"><a href="${RADAR_URL}" target="_blank" rel="noopener">Abrir o Radar</a> · <a href="#" id="rsem-sair">Sair do Radar</a></p>`;
    pn().querySelector('#rsem-go').onclick = () => rodar();
    pn().querySelector('#rsem-auto').onchange = e => GM_setValue('sem_auto', e.target.checked);
    pn().querySelector('#rsem-sair').onclick = e => { e.preventDefault(); GM_deleteValue('radar_refresh'); idToken = null; tela(); };
  }
  const resumo = r => `<p class="ok">✓ ${r.lidos} processos no Radar · ${r.achados} navios encontrados no Semafórico</p>
    ${r.barra.length ? `<p>Chegaram à barra: <b>${esc(r.barra.join(', '))}</b></p>` : ''}${r.atracados.length ? `<p>Atracaram: <b>${esc(r.atracados.join(', '))}</b></p>` : ''}
    ${r.difs.length ? `<p>Previsão diferente (aprovar no Radar): <b>${esc(r.difs.join(', '))}</b></p>` : ''}${r.semNavio ? `<p class="nt">${r.semNavio} processos sem navio informado foram ignorados.</p>` : ''}`;
  async function rodar(silencioso) {
    const prog = t => { const r = box.querySelector('#rsem-res'); if (r) r.innerHTML = `<p class="nt">${esc(t)}</p>`; };
    try { ultimo = await sincronizar(prog); if (!silencioso || box.classList.contains('open')) tela(); }
    catch (e) {
      if (e && e.message === 'LOGIN') return tela('Faça login no Radar de novo.');
      if (e && e.message === 'SEMAFORICO_LOGIN') return tela('<p class="er">A sessão do Semafórico expirou. Entre de novo no site e sincronize.</p>');
      tela(`<p class="er">Erro ${esc((e && e.status) || '')}: ${e && e.status === 403 ? 'seu usuário não tem permissão de edição no Radar.' : 'não consegui sincronizar.'}</p>`);
    }
  }
  setInterval(() => {
    if (!GM_getValue('sem_auto', false) || !GM_getValue('radar_refresh')) return;
    if (Date.now() - (GM_getValue('sem_ultima') || 0) >= INTERVALO_AUTO_MIN * 60000) rodar(true);
  }, 60000);
})();
