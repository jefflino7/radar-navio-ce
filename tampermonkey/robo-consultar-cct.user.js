// ==UserScript==
// @name         Robô Consultar CCT – Sigraweb (Aduana)
// @namespace    aduana.jl
// @version      2.0
// @description  Um robô só, em duas abas. No Sigraweb: clica no "Consultar" (CCT Marítimo / CCT Aéreo) dos processos sem chegada ou sem presença e manda o resumo do aéreo por e-mail (noreply@aduana.org). No Portal Único (aba logada com o certificado): consulta a Situação Atual da carga dos HAWBs aéreos em andamento (recepcionada, local, bloqueio, PG FRETE) e avisa quando muda. Roda no seu navegador: não usa créditos do Claude.
// @author       Jeferson Lino
// @match        https://app.sigraweb.com/*
// @match        https://portalunico.siscomex.gov.br/ccta/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/robo-consultar-cct.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/robo-consultar-cct.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const NO_PORTAL = location.hostname === 'portalunico.siscomex.gov.br';
  if (NO_PORTAL) puGancho();   // precisa entrar antes do Portal fazer as consultas dele
  const API = 'https://api.sigraweb.com';
  // Radar Navio/CE (aduana-radar-navio): só para deixar o resumo do aéreo na fila de e-mails
  const FB_KEY = 'AIzaSyCQ2cAMlUIt2c6Re9UZyI8KWBCca8FL9Hc';
  const FB_PROJ = 'aduana-radar-navio';
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const HORARIOS_PADRAO = '08:00,10:00,12:00,14:00,16:00,18:00';
  const KEY = 'roboConsultarCCT_v1';
  const LOCK = 'roboConsultarCCT_lock';
  const P = '-public-id.-public-processo.id.';

  // ---------- estado ----------
  const padrao = () => ({
    fila: [], feitos: [], semCe: [], rodando: false, pausado: false,
    erroSeguidos: 0, ultimaTriagem: null, ultimaRodada: null,
    cfg: { diasEta: 3, auto: false, horarios: HORARIOS_PADRAO, limite: 0, emailAereo: true },
    rodadasAuto: {}
  });
  let S;
  try { S = Object.assign(padrao(), JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) { S = padrao(); }
  S.cfg = Object.assign(padrao().cfg, S.cfg || {});
  if (S.cfg.horarios === '08:00,14:00') S.cfg.horarios = HORARIOS_PADRAO;
  const salvar = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };

  // ---------- utilidades ----------
  const dorme = ms => new Promise(r => setTimeout(r, ms));
  const inj = () => { try { return W.angular && W.angular.element(document.body).injector(); } catch (e) { return null; } };
  const http = () => inj().get('$http');
  const empresa = () => { try { return inj().get('UserService').getEmpresa().id; } catch (e) { return null; } };
  const br = iso => {
    if (!iso) return '';
    const d = new Date(String(iso).replace(/\+0000$/, 'Z'));
    if (isNaN(d)) return String(iso);
    const p = n => String(n).padStart(2, '0');
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  const hojeMais = n => { const d = new Date(); d.setHours(23, 59, 59, 0); d.setDate(d.getDate() + n); return d; };
  const ceValido = ce => /^\d{10,}$/.test(String(ce || '').trim()) && Number(ce) > 0;

  // ---------- login no Radar (Firebase REST) ----------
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

  // ---------- consulta ao painel (lista de processos) ----------
  async function listar(filtros) {
    const emp = empresa();
    const consulta = {
      tabela: 'imp_processo',
      colunas: [P + 'codigo', '-public-id_modal.-global-sx_modal.id.nome', 'doc_carga', 'ce_mercante',
        'dt_embarque', 'dt_previsao_chegada', 'dt_chegada_brasil', 'dt_chegada_local_despacho', 'dt_presenca_carga', '@status'],
      filtros: filtros.concat([{ coluna: '@status', op: '!=', valor: 'Encerrados' }]),
      limite: 200
    };
    let pg = 0, todos = [];
    while (pg < 15) {
      const r = (await http().post(API + '/empresa/' + emp + '/painel-controle/widget-dados',
        { tipo: 'tabela', consulta, filtros_painel: [], pagina: pg })).data;
      const L = (r && r.registros) || [];
      todos = todos.concat(L);
      pg++;
      if (!L.length || pg >= (r.total_paginas || 1)) break;
    }
    return todos;
  }

  async function triar() {
    msg('Triagem: buscando processos…');
    const semChegada = await listar([
      { coluna: 'dt_embarque', op: 'PREENCHIDO' },
      { coluna: 'dt_chegada_brasil', op: 'NÃO PREENCHIDO' }
    ]);
    const semPresenca = await listar([
      { coluna: 'dt_chegada_brasil', op: 'PREENCHIDO' },
      { coluna: 'dt_presenca_carga', op: 'NÃO PREENCHIDO' },
      { coluna: P + 'dt_registro', op: 'NÃO PREENCHIDO' }
    ]);
    const limite = hojeMais(Number(S.cfg.diasEta) || 0);
    const vistos = new Set(), fila = [], semCe = [];
    const add = (r, motivo) => {
      if (vistos.has(r.id)) return; vistos.add(r.id);
      const modal = r['-public-id_modal.-global-sx_modal.id.nome'] || '';
      const base = {
        id: r.id, codigo: r[P + 'codigo'], modal, motivo,
        docCarga: r.doc_carga || '', ce: r.ce_mercante || '',
        eta: r.dt_previsao_chegada || '', antes: {
          embarque: r.dt_embarque || '', chegada: r.dt_chegada_brasil || '',
          localDespacho: r.dt_chegada_local_despacho || '', presenca: r.dt_presenca_carga || ''
        }
      };
      if (/mar/i.test(modal)) {
        if (!ceValido(base.ce)) { semCe.push(base); return; }
        base.tipo = 'cct-maritimo';
      } else if (/a[ée]re/i.test(modal)) {
        if (!String(base.docCarga).trim()) { semCe.push(Object.assign(base, { falta: 'Doc. Carga (HAWB)' })); return; }
        base.tipo = 'cct-aereo';
      } else return; // rodoviário e outros: fora do robô
      // sem chegada: só ETA vencida/próxima ou sem ETA
      if (motivo === 'sem chegada' && base.eta) {
        const eta = new Date(String(base.eta).replace(/\+0000$/, 'Z'));
        if (!isNaN(eta) && eta > limite) return;
      }
      fila.push(base);
    };
    semChegada.forEach(r => add(r, 'sem chegada'));
    semPresenca.forEach(r => add(r, 'sem presença'));
    fila.sort((a, b) => String(a.eta || '0').localeCompare(String(b.eta || '0')));
    S.fila = fila; S.semCe = semCe.map(x => Object.assign({ falta: x.falta || 'CE Mercante' }, x));
    S.ultimaTriagem = new Date().toISOString();
    salvar(); desenhar();
    msg('Triagem: ' + fila.length + ' para consultar · ' + S.semCe.length + ' sem CE/HAWB (lista no relatório).');
    try { await publicarAereo(); } catch (e) { console.warn('[Robô CCT] lista do aéreo', e); }
    return fila.length;
  }

  // ---------- lista do aéreo para a aba do Portal Único (mesmo robô, outra aba) ----------
  // Processos aéreos com HAWB, embarcados e sem DUIMP registrada. Fica guardada no próprio Tampermonkey
  // (vale para as duas abas); não grava no Firebase.
  async function publicarAereo() {
    const rows = await listar([
      { coluna: 'dt_embarque', op: 'PREENCHIDO' },
      { coluna: P + 'dt_registro', op: 'NÃO PREENCHIDO' }
    ]);
    const imp = S.impAereo || {}, lista = {};
    rows.forEach(r => {
      if (!/a[ée]re/i.test(r['-public-id_modal.-global-sx_modal.id.nome'] || '')) return;
      const hawb = String(r.doc_carga || '').trim().toUpperCase();
      if (!hawb) return;
      lista[String(r.id)] = { codigo: r[P + 'codigo'] || '', docCarga: hawb, importador: imp[String(r.id)] || '' };
    });
    GM_setValue('cct_aereo_lista', JSON.stringify({ em: Date.now(), lista }));
  }
  const sitGuardada = id => { try { const x = (JSON.parse(GM_getValue('cct_aereo_sit') || '{}'))[String(id)]; return x && x.sit && !x.sit.entregue ? x.sit : null; } catch (e) { return null; } };

  // ---------- consulta CCT de um processo ----------
  async function consultar(item) {
    const emp = empresa();
    const t = (await http().post(API + '/empresa/' + emp + '/importacao/' + item.id + '/' + item.tipo + '?detalhe=true')).data;
    if (!t || !t.id) throw new Error('A consulta não foi aceita pelo Sigraweb');
    const usuario = t.idUsuario;
    let st = null;
    for (let i = 0; i < 60; i++) { // até ~2 min
      await dorme(2000);
      st = (await http().get(API + '/usuario/' + usuario + '/tarefa/status/' + t.id)).data;
      if (st && (st.progresso >= 100 || st.progresso < 0 || st.finalizado || st.cancelada)) break;
    }
    if (!st || st.progresso < 0) return { ok: false, retorno: (st && st.status) || 'Sem resposta' };
    if (!(st.progresso >= 100)) return { ok: false, retorno: 'Demorou mais de 2 min (o Sigraweb continua processando)' };
    await dorme(800);
    const p = (await http().get(API + '/empresa/' + emp + '/importacao/' + item.id)).data || {};
    const imp = p.parceiro ? (p.parceiro.razaoSocial || p.parceiro.nome || '') : '';
    return {
      ok: true, retorno: st.status || 'Concluído', importador: imp,
      depois: { embarque: p.dtEmbarque || '', chegada: p.dtChegadaBrasil || '', localDespacho: p.dtChegadaLocalDespacho || '', presenca: p.dtPresencaCarga || '' }
    };
  }

  // ---------- rodada ----------
  function pegarTrava() {
    const agora = Date.now();
    try {
      const l = JSON.parse(localStorage.getItem(LOCK) || 'null');
      if (l && l.ate > agora && l.aba !== ABA) return false;
      localStorage.setItem(LOCK, JSON.stringify({ aba: ABA, ate: agora + 90000 }));
      return true;
    } catch (e) { return true; }
  }
  const soltarTrava = () => { try { const l = JSON.parse(localStorage.getItem(LOCK) || 'null'); if (l && l.aba === ABA) localStorage.removeItem(LOCK); } catch (e) {} };
  const ABA = Math.random().toString(36).slice(2);

  async function rodar() {
    if (S.rodando && !pegarTrava()) return;
    if (!pegarTrava()) { msg('Outra aba do Sigraweb já está rodando o robô.'); return; }
    if (!empresa()) { msg('Entre no Sigraweb primeiro.'); soltarTrava(); return; }
    if (!S.fila.length) await triar();
    S.rodando = true; S.pausado = false; S.erroSeguidos = 0; salvar(); desenhar();
    const lim = Number(S.cfg.limite) || 0; let n = 0;
    const inicioRodada = S.feitos.length, rodadaHora = new Date().toTimeString().slice(0, 5);
    while (S.fila.length && !S.pausado) {
      if (lim && n >= lim) break;
      pegarTrava();
      const item = S.fila[0];
      msg('Consultando ' + item.codigo + ' (' + (item.tipo === 'cct-aereo' ? 'CCT Aéreo' : 'CCT Marítimo') + ')… faltam ' + S.fila.length);
      let res;
      try { res = await consultar(item); }
      catch (e) { res = { ok: false, retorno: 'Erro: ' + ((e && (e.statusText || e.message || e.status)) || e) }; }
      const mudou = res.ok ? Object.keys(res.depois).filter(k => (res.depois[k] || '') !== (item.antes[k] || '')) : [];
      S.feitos.push(Object.assign({}, item, res, { mudou, quando: new Date().toISOString() }));
      if (res.ok && res.importador && item.tipo === 'cct-aereo') (S.impAereo = S.impAereo || {})[String(item.id)] = res.importador;
      S.fila.shift(); n++;
      if (res.ok || /CE|Consignat|conhecimento|n[ãa]o encontrad/i.test(res.retorno)) S.erroSeguidos = 0; else S.erroSeguidos++;
      salvar(); desenhar();
      if (S.erroSeguidos >= 3) { S.pausado = true; msg('Pausado: 3 erros seguidos. Confira o login e o relatório.'); break; }
      await dorme(1500);
    }
    S.rodando = false; S.ultimaRodada = new Date().toISOString(); salvar(); desenhar(); soltarTrava();
    try { await resumoAereo(S.feitos.slice(inicioRodada), rodadaHora); } catch (e) { console.warn('[Robô CCT] e-mail', e); msg('Não consegui deixar o e-mail do aéreo na fila: ' + (e.message || e.status || e)); }
    const ok = S.feitos.filter(f => f.mudou && f.mudou.length).length;
    if (!S.pausado) msg('Rodada concluída. ' + S.feitos.length + ' consultados, ' + ok + ' com datas novas.');
  }

  // ---------- e-mail do aéreo: deixa o resumo da rodada na fila; o robô do GitHub envia pela noreply ----------
  const curto = iso => { const t = br(iso); return t ? t.slice(0, 5) + t.slice(10) : ''; };   // dd/mm hh:mm
  // Datas vão em ISO (o robô do GitHub calcula "há X dias" e "atrasado X") + id para o link do Sigraweb.
  const iso = v => { if (!v) return ''; const d = new Date(String(v).replace(/\+0000$/, 'Z')); return isNaN(d) ? '' : d.toISOString(); };
  async function resumoAereo(feitos, hora) {
    if (!S.cfg.emailAereo) return;
    if (!GM_getValue('radar_refresh')) { msg('E-mail do aéreo: entre no Radar (no painel deste robô) para enviar os resumos.'); return; }
    sincronizar();
    const aereo = feitos.filter(f => f.ok && f.tipo === 'cct-aereo');
    const base = f => { const o = { id: f.id || '', codigo: f.codigo, importador: f.importador || '', docCarga: f.docCarga || '' }; const st = sitGuardada(f.id); if (st) o.sit = st; return o; };
    const chegadas = aereo.filter(f => (f.mudou || []).includes('chegada') && f.depois.chegada).map(f => Object.assign(base(f), { chegada: curto(f.depois.chegada), chegadaIso: iso(f.depois.chegada), localDespacho: curto(f.depois.localDespacho) }));
    const presencas = aereo.filter(f => (f.mudou || []).includes('presenca') && f.depois.presenca).map(f => Object.assign(base(f), { chegada: curto(f.depois.chegada || f.antes.chegada), chegadaIso: iso(f.depois.chegada || f.antes.chegada), presenca: curto(f.depois.presenca) }));
    const hoje = new Date().toLocaleDateString('pt-BR'), agora = new Date();
    // o que precisa de atenção agora (sem HAWB ou ETA vencido sem chegada)
    const pendentes = S.semCe.filter(x => /a[ée]re/i.test(x.modal)).map(x => Object.assign(base(x), { docCarga: '', situacao: 'Sem HAWB no Sigraweb', detalhe: 'não dá para consultar o CCT', etaIso: iso(x.eta) }))
      .concat(aereo.filter(f => f.motivo === 'sem chegada' && !f.depois.chegada && f.eta && new Date(String(f.eta).replace(/\+0000$/, 'Z')) < agora)
        .map(f => Object.assign(base(f), { situacao: 'ETA vencido sem chegada', detalhe: 'ETA ' + curto(f.eta), etaIso: iso(f.eta) })));
    // acumula o dia para o resumo da última rodada
    if (!S.diaAereo || S.diaAereo.data !== hoje) S.diaAereo = { data: hoje, chegadas: [], presencas: [] };
    const junta = (lista, novos) => novos.forEach(n => { const i = lista.findIndex(x => x.codigo === n.codigo); if (i >= 0) lista[i] = n; else lista.push(n); });
    junta(S.diaAereo.chegadas, chegadas); junta(S.diaAereo.presencas, presencas);
    const hs = horasCfg().sort();
    const proxima = hs.find(h => h > hora) || '';
    const ultima = hs.length && hora >= hs[hs.length - 1];
    const quem = GM_getValue('radar_email') || '';
    if (ultima) {                                                              // última rodada: um resumo do dia (inclui a novidade desta rodada)
      const d = S.diaAereo;
      if (d.enviado) { salvar(); return; }                                     // resumo do dia sai uma vez só
      if (!d.chegadas.length && !d.presencas.length && !pendentes.length) { salvar(); return; }
      await gravar([wNovo('ra_email_fila', idAuto(), { tipo: 'cct-aereo-dia', enviado: false, data: hoje, rodada: hora, chegadas: d.chegadas, presencas: d.presencas, atencao: pendentes, criadoEm: Date.now(), criadoPor: quem })]);
      S.diaAereo.enviado = true; salvar();
      msg(`Resumo do dia do aéreo na fila: ${d.chegadas.length} chegada(s) · ${d.presencas.length} presença(s) · ${pendentes.length} pendência(s). Sai em até 1 hora.`);
      return;
    }
    if (!chegadas.length && !presencas.length) { salvar(); return; }          // rodada sem novidade: sem e-mail
    let atencao = [];
    if (S.atencaoAereoDia !== hoje) atencao = pendentes;                       // "precisam de atenção": 1x por dia
    await gravar([wNovo('ra_email_fila', idAuto(), { tipo: 'cct-aereo', enviado: false, data: hoje, rodada: hora, proxima, chegadas, presencas, atencao, criadoEm: Date.now(), criadoPor: quem })]);
    if (atencao.length) S.atencaoAereoDia = hoje;
    salvar();
    msg(`E-mail do aéreo na fila: ${chegadas.length} chegada(s) · ${presencas.length} presença(s). Sai em até 1 hora.`);
  }

  // Várias abas do Sigraweb abertas: cada uma tem sua cópia do estado. Antes de decidir rodada ou e-mail,
  // puxa do armazenamento o que outra aba já fez (rodadas do dia, resumo enviado, atenção do dia).
  function sincronizar() {
    try {
      const g = JSON.parse(localStorage.getItem(KEY) || '{}');
      S.rodadasAuto = Object.assign({}, g.rodadasAuto || {}, S.rodadasAuto || {});
      if (g.atencaoAereoDia) S.atencaoAereoDia = g.atencaoAereoDia;
      const a = g.diaAereo, b = S.diaAereo, hoje = new Date().toLocaleDateString('pt-BR');
      if (a && a.data === hoje) {
        if (!b || b.data !== hoje) S.diaAereo = a;
        else {
          b.enviado = a.enviado || b.enviado;
          ['chegadas', 'presencas'].forEach(k => (a[k] || []).forEach(n => { if (!(b[k] || (b[k] = [])).some(x => x.codigo === n.codigo)) b[k].push(n); }));
        }
      }
    } catch (e) {}
  }

  // aceita vírgula, ponto e vírgula ou espaço entre os horários ("14:00;16:00" eram lidos como um só)
  function horasCfg() { return (S.cfg.horarios || '').split(/[,;\s]+/).map(x => x.trim()).filter(x => /^\d{1,2}:\d{2}$/.test(x)).map(x => x.padStart(5, '0')); }

  // ---------- automático ----------
  function verificarAuto() {
    if (!S.cfg.auto || S.rodando) return;
    sincronizar();
    const agora = new Date(), dia = agora.toISOString().slice(0, 10);
    const hm = agora.toTimeString().slice(0, 5);
    horasCfg().forEach(h => {
      const chave = dia + ' ' + h;
      if (hm >= h && !S.rodadasAuto[chave]) {
        S.rodadasAuto[chave] = true;
        Object.keys(S.rodadasAuto).forEach(k => { if (k.slice(0, 10) < dia) delete S.rodadasAuto[k]; });
        salvar();
        S.fila = []; S.feitos = [];
        triar().then(() => rodar());
      }
    });
  }

  // ---------- relatório (CSV) ----------
  function relatorio() {
    const cab = ['Processo', 'Modal', 'Motivo', 'Consulta', 'Resultado', 'Retorno do Portal', 'Campos alterados',
      'Embarque antes', 'Embarque depois', 'Chegada antes', 'Chegada depois',
      'Local Despacho antes', 'Local Despacho depois', 'Presença antes', 'Presença depois', 'ETA', 'Quando'];
    const nomes = { embarque: 'Embarque', chegada: 'Chegada no Brasil', localDespacho: 'Chegada no Local de Despacho', presenca: 'Presença de Carga' };
    const L = [cab];
    S.feitos.forEach(f => {
      const d = f.depois || {};
      L.push([f.codigo, f.modal, f.motivo, f.tipo === 'cct-aereo' ? 'CCT Aéreo' : 'CCT Marítimo',
        f.ok ? (f.mudou.length ? 'Datas novas' : 'Sem novidade') : 'Erro', f.retorno || '',
        (f.mudou || []).map(k => nomes[k]).join(', '),
        br(f.antes.embarque), br(d.embarque), br(f.antes.chegada), br(d.chegada),
        br(f.antes.localDespacho), br(d.localDespacho), br(f.antes.presenca), br(d.presenca), br(f.eta), br(f.quando)]);
    });
    S.semCe.forEach(f => L.push([f.codigo, f.modal, f.motivo, '', 'Não consultado', 'Falta ' + f.falta, '', br(f.antes.embarque), '', br(f.antes.chegada), '', '', '', '', '', br(f.eta), '']));
    const csv = '﻿' + L.map(l => l.map(v => { const x = String(v == null ? '' : v); return /[;"\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; }).join(';')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = 'Robo Consultar CCT ' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ===== Barra de Robôs Aduana (v1) — o mesmo bloco vai em cada robô; o primeiro que carrega cria a barra =====
  function aduanaDock() {
    let d = document.getElementById('aduana-dock');
    if (d) return d;
    if (!document.getElementById('aduana-dock-css')) {
      const st = document.createElement('style'); st.id = 'aduana-dock-css';
      st.textContent = `#aduana-dock{position:fixed;left:46px;bottom:10px;z-index:2147483000;display:flex;align-items:center;gap:6px;font:600 12px/1 "Segoe UI",system-ui,sans-serif}
#aduana-dock-bar{display:flex;gap:6px;align-items:center;background:#ffffffee;border:1px solid #d5dbe5;border-radius:12px;padding:5px;box-shadow:0 4px 16px rgba(15,23,42,.16)}
#aduana-dock.mini #aduana-dock-bar{display:none}
.aduana-chip{display:flex;align-items:center;gap:6px;border:1px solid #e2e8f0;background:#fff;color:#0f172a;border-radius:9px;padding:6px 10px;cursor:pointer;white-space:nowrap;border-left:4px solid var(--c,#4f46e5)}
.aduana-chip:hover{background:#f5f7fb}.aduana-chip.on{background:var(--c,#4f46e5);color:#fff}
.aduana-chip .bdg{min-width:16px;padding:2px 5px;border-radius:9px;background:var(--bc,#e11d48);color:#fff;font-size:10.5px;text-align:center}
.aduana-chip .bdg:empty{display:none}
#aduana-dock-min{border:1px solid #d5dbe5;background:#fff;border-radius:9px;width:28px;height:28px;cursor:pointer;color:#475569;font:700 14px system-ui;box-shadow:0 4px 16px rgba(15,23,42,.12)}
.aduana-painel{position:fixed!important;left:46px!important;bottom:56px!important;top:auto!important;right:auto!important;z-index:2147483001!important;display:none!important;max-height:calc(100vh - 90px);overflow:auto}
.aduana-painel.aberto{display:block!important}`;
      document.head.appendChild(st);
    }
    d = document.createElement('div'); d.id = 'aduana-dock';
    d.innerHTML = '<div id="aduana-dock-bar"></div><button id="aduana-dock-min" title="Recolher / mostrar os robôs">–</button>';
    document.body.appendChild(d);
    const mini = () => { try { return localStorage.getItem('aduana-dock-mini') === '1'; } catch (e) { return false; } };
    const aplicar = () => { d.classList.toggle('mini', mini()); d.querySelector('#aduana-dock-min').textContent = mini() ? '🤖' : '–'; };
    d.querySelector('#aduana-dock-min').onclick = () => { try { localStorage.setItem('aduana-dock-mini', mini() ? '0' : '1'); } catch (e) { } aplicar(); if (mini()) aduanaDockFecharTodos(); };
    aplicar();
    return d;
  }
  function aduanaDockFecharTodos() {
    document.documentElement.dataset.aduanaDockAberto = '';
    document.querySelectorAll('.aduana-painel.aberto').forEach(p => p.classList.remove('aberto'));
    document.querySelectorAll('.aduana-chip.on').forEach(c => c.classList.remove('on'));
  }
  // id: único; icone/rotulo: texto do botão; cor: destaque; ordem: posição; painel: elemento do robô (opcional)
  function aduanaDockBotao({ id, icone, rotulo, cor, ordem, painel, titulo, aoAbrir }) {
    const bar = aduanaDock().querySelector('#aduana-dock-bar');
    let b = document.getElementById('aduana-chip-' + id);
    if (!b) {
      b = document.createElement('button'); b.id = 'aduana-chip-' + id; b.className = 'aduana-chip'; b.type = 'button';
      b.innerHTML = `<span>${icone || ''}</span><span class="rot"></span><span class="bdg"></span>`;
      b.dataset.ordem = ordem || 50;
      const depois = [...bar.children].find(x => +x.dataset.ordem > +b.dataset.ordem);
      bar.insertBefore(b, depois || null);
    }
    b.style.setProperty('--c', cor || '#4f46e5');
    b.querySelector('.rot').textContent = rotulo; b.title = titulo || rotulo;
    if (painel) painel.classList.add('aduana-painel');
    b.onclick = () => {
      const jaAberto = !!(painel && painel.classList.contains('aberto'));
      aduanaDockFecharTodos();
      if (painel && !jaAberto) { painel.classList.add('aberto'); b.classList.add('on'); document.documentElement.dataset.aduanaDockAberto = id; aoAbrir && aoAbrir(); }
    };
    return {
      botao: b,
      badge(txt, corBadge) { const e = b.querySelector('.bdg'); e.textContent = txt == null ? '' : String(txt); e.style.setProperty('--bc', corBadge || '#e11d48'); },
      rotulo(t) { b.querySelector('.rot').textContent = t; },
      titulo(t) { b.title = t; },
      abrir() { if (painel && !painel.classList.contains('aberto')) b.click(); },
      fechar() { if (painel && painel.classList.contains('aberto')) b.click(); },
      aberto() { return !!(painel && painel.classList.contains('aberto')); }
    };
  }
  // ===== fim da Barra de Robôs Aduana =====

  // ---------- painel (dentro da Barra de Robôs Aduana) ----------
  let box, txt, chip;
  function msg(t) { if (txt) txt.textContent = t; }
  function desenhar() {
    if (!box) return;
    const ok = S.feitos.filter(f => f.ok && f.mudou.length).length, erro = S.feitos.filter(f => !f.ok).length;
    box.querySelector('#rc-num').innerHTML =
      '<b>' + S.fila.length + '</b> na fila · <b>' + S.feitos.length + '</b> consultados · <b>' + ok + '</b> com datas novas · ' + erro + ' erro(s) · ' + S.semCe.length + ' sem CE/HAWB';
    box.querySelector('#rc-ini').disabled = S.rodando;
    box.querySelector('#rc-pau').disabled = !S.rodando;
    box.querySelector('#rc-auto').checked = !!S.cfg.auto;
    if (chip) { chip.badge(S.rodando ? '…' : (S.fila.length || ''), S.rodando ? '#6425d1' : '#e11d48'); chip.titulo('Robô Consultar CCT · ' + S.fila.length + ' na fila · ' + S.feitos.length + ' consultados'); }
  }
  function montar() {
    if (box || !document.body) return;
    box = document.createElement('div');
    box.style.cssText = 'width:330px;background:#fff;border:1px solid #c9bdf0;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:12px Segoe UI,Arial,sans-serif;color:#1f2937';
    box.innerHTML =
      '<div id="rc-top" style="background:#6425d1;color:#fff;padding:7px 10px;border-radius:10px 10px 0 0;display:flex;justify-content:space-between;align-items:center;cursor:pointer"><b>Robô Consultar CCT</b><span id="rc-min">×</span></div>' +
      '<div id="rc-corpo" style="padding:9px 10px;display:grid;gap:7px">' +
      '<div id="rc-num"></div><div id="rc-msg" style="color:#555;min-height:16px"></div>' +
      '<div style="display:flex;gap:5px;flex-wrap:wrap">' +
      ['tri:Triagem', 'ini:Iniciar', 'pau:Pausar', 'rel:Relatório', 'zer:Zerar'].map(x => { const [i, t] = x.split(':'); return '<button id="rc-' + i + '" style="padding:4px 8px;border:1px solid #c9bdf0;border-radius:6px;background:#f6f3ff;cursor:pointer">' + t + '</button>'; }).join('') +
      '</div>' +
      '<label style="display:flex;gap:6px;align-items:center">ETA até hoje + <input id="rc-dias" type="number" min="0" style="width:44px"> dias (ou sem ETA)</label>' +
      '<label style="display:flex;gap:6px;align-items:center">Limite por rodada <input id="rc-lim" type="number" min="0" style="width:52px"> <span style="color:#777">(0 = todos)</span></label>' +
      '<label style="display:flex;gap:6px;align-items:center"><input id="rc-auto" type="checkbox"> Automático nos horários <input id="rc-hor" style="width:96px"></label>' +
      '<label style="display:flex;gap:6px;align-items:center"><input id="rc-mail" type="checkbox"> E-mail do aéreo (resumo por rodada, pela noreply)</label>' +
      '<div id="rc-radar" style="border-top:1px solid #eee;padding-top:6px"></div>' +
      '<div style="color:#777">Roda enquanto alguma aba do Sigraweb estiver aberta. Não usa créditos do Claude.</div>' +
      '</div>';
    document.body.appendChild(box);
    txt = box.querySelector('#rc-msg');
    const q = s => box.querySelector(s);
    q('#rc-dias').value = S.cfg.diasEta; q('#rc-lim').value = S.cfg.limite; q('#rc-hor').value = S.cfg.horarios;
    chip = aduanaDockBotao({ id: 'consultar-cct', icone: '🔎', rotulo: 'CCT', cor: '#6425d1', ordem: 20, painel: box, titulo: 'Robô Consultar CCT' });
    q('#rc-top').onclick = () => chip.fechar();
    q('#rc-tri').onclick = () => { if (!S.rodando) { S.feitos = []; triar().catch(e => msg('Erro na triagem: ' + (e.status || e.message || e))); } };
    q('#rc-ini').onclick = () => rodar().catch(e => { S.rodando = false; salvar(); desenhar(); soltarTrava(); msg('Erro: ' + (e.status || e.message || e)); });
    q('#rc-pau').onclick = () => { S.pausado = true; salvar(); msg('Pausando depois do processo atual…'); };
    q('#rc-rel').onclick = relatorio;
    q('#rc-zer').onclick = () => { if (S.rodando) return; if (confirm('Zerar fila e resultados do robô?')) { const { cfg, rodadasAuto, diaAereo, atencaoAereoDia, impAereo } = S; S = Object.assign(padrao(), { cfg, rodadasAuto, diaAereo, atencaoAereoDia, impAereo }); /* zerar não refaz as rodadas nem os e-mails do dia */ salvar(); desenhar(); msg('Zerado.'); } };
    q('#rc-dias').onchange = e => { S.cfg.diasEta = Number(e.target.value) || 0; salvar(); };
    q('#rc-lim').onchange = e => { S.cfg.limite = Number(e.target.value) || 0; salvar(); };
    q('#rc-hor').onchange = e => { S.cfg.horarios = e.target.value; salvar(); };
    q('#rc-auto').onchange = e => { S.cfg.auto = e.target.checked; salvar(); msg(S.cfg.auto ? 'Automático ligado: ' + S.cfg.horarios : 'Automático desligado.'); };
    q('#rc-mail').checked = S.cfg.emailAereo !== false;
    q('#rc-mail').onchange = e => { S.cfg.emailAereo = e.target.checked; salvar(); };
    telaRadar();
    if (S.rodando) { S.rodando = false; salvar(); msg('A rodada anterior foi interrompida. Clique em Iniciar para continuar.'); }
    desenhar();
  }

  function telaRadar(erro) {
    const d = box.querySelector('#rc-radar');
    if (GM_getValue('radar_refresh')) {
      d.innerHTML = '<span style="color:#137a3a">✓ Conectado ao Radar como ' + esc(GM_getValue('radar_email') || '') + '</span> · <a href="#" id="rc-sair">sair</a>';
      d.querySelector('#rc-sair').onclick = ev => { ev.preventDefault(); GM_deleteValue('radar_refresh'); telaRadar(); };
      return;
    }
    d.innerHTML = '<div style="color:#555;margin-bottom:4px">Para enviar os e-mails do aéreo, entre com o login do Radar Navio/CE:</div>' +
      '<input id="rc-em" type="email" placeholder="E-mail" style="width:100%;margin-bottom:4px" value="' + esc(GM_getValue('radar_email') || '') + '">' +
      '<input id="rc-pw" type="password" placeholder="Senha" style="width:100%;margin-bottom:4px">' +
      '<button id="rc-ent" style="padding:4px 8px;border:1px solid #c9bdf0;border-radius:6px;background:#f6f3ff;cursor:pointer">Entrar</button> <span style="color:#b42318">' + esc(erro || '') + '</span>';
    d.querySelector('#rc-ent').onclick = async () => { try { await entrar(d.querySelector('#rc-em').value.trim(), d.querySelector('#rc-pw').value); telaRadar(); } catch (e) { telaRadar('E-mail ou senha inválidos.'); } };
  }

  // =====================================================================
  // ABA DO PORTAL ÚNICO — Situação Atual da carga (aéreo)
  // Usa a sessão do certificado desta aba (cookie + X-CSRF-Token). Na 1ª vez,
  // aprende a busca pelo HAWB com uma consulta sua em "Gerenciar Cargas".
  // =====================================================================
  const PU_BACK = '/ccta-backend/api';
  const PU_LOCK = 'cctPortal_lock';
  const PU_INTERVALO_MIN = 60, PU_HORA_INI = 7, PU_HORA_FIM = 19;
  const p2 = n => String(n).padStart(2, '0');
  const puCurto = v => { const d = new Date(v); return isNaN(d) ? '' : `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
  const puJSON = (k, def) => { try { return JSON.parse(GM_getValue(k) || 'null') || def; } catch (e) { return def; } };
  let puUltimaBusca = null, puRodando = false, puBox = null, puChip = null;
  const PU_ABA = Math.random().toString(36).slice(2);

  function puCaminho(obj, alvo, cam = []) {                 // onde está o id da carga na resposta da busca
    if (obj == null) return null;
    if (typeof obj !== 'object') return String(obj) === String(alvo) ? cam : null;
    for (const k of Object.keys(obj)) { const r = puCaminho(obj[k], alvo, cam.concat(Array.isArray(obj) ? 0 : k)); if (r) return r; }
    return null;
  }
  function puObservar(url, texto) {
    try {
      const u = String(url);
      const mb = u.match(/\/ccta-backend\/api\/(.+?)\/([A-Za-z0-9-]{5,})\?situacao=([A-Z])/);
      if (mb && !/detalhe/.test(u)) { puUltimaBusca = { hawb: mb[2], url: u, json: JSON.parse(texto) }; return; }
      const md = u.match(/\/ccta-backend\/api\/carga\/(\d+)\/detalhe/);
      if (md && puUltimaBusca) {
        const cam = puCaminho(puUltimaBusca.json, md[1]);
        const base = puUltimaBusca.url.replace(/^https?:\/\/[^/]+/, ''), i = base.indexOf(puUltimaBusca.hawb);
        if (cam && i >= 0) {
          GM_setValue('pu_busca', JSON.stringify({ tpl: base.slice(0, i) + '{HAWB}' + base.slice(i + puUltimaBusca.hawb.length), caminho: cam, em: Date.now() }));
          puMsg('Aprendi a busca do Portal. Já posso consultar sozinho.'); puDesenhar();
        }
        puUltimaBusca = null;
      }
    } catch (e) { }
  }
  function puGancho() {
    const X = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
    if (!X || X.__aduanaPU) return;
    X.__aduanaPU = true;
    const open = X.open;
    X.open = function (m, u) { this.__puUrl = u; this.addEventListener('load', () => { if (this.status === 200 && typeof this.responseText === 'string') puObservar(this.__puUrl, this.responseText); }); return open.apply(this, arguments); };
  }
  function puGet(caminho) {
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
  async function puIdCarga(hawb) {
    const b = puJSON('pu_busca', null); if (!b) throw new Error('APRENDER');
    let j;
    try { j = await puGet(b.tpl.replace('{HAWB}', encodeURIComponent(hawb))); }
    catch (e) { if ([400, 404, 422].includes(e.status)) return null; throw e; }
    let v = j; for (const k of b.caminho) { if (v == null) break; v = Array.isArray(v) ? v[0] : v[k]; }
    return v == null || v === '' ? null : v;
  }
  // Mesmos dados da aba "Situação Atual" de Detalhar carga
  function puSituacao(d) {
    const sit = (d && d.situacao) || {};
    const est = (sit.estoques || []).slice().sort((a, b) => String(b.dataHoraSituacao || '').localeCompare(String(a.dataHoraSituacao || '')))[0];
    const info = (((d || {}).informacaoGeral || {}).dadosConhecimento || {}).info || {};
    const bq = (d && d.bloqueado) || null, bqTxt = bq ? (bq.enumeracao || '') + ' ' + (bq.valor || '') : '';
    const frete = (((d || {}).informacaoGeral || {}).frete) || {};
    const saidas = sit.documentosSaida || [];
    const situacao = est && est.situacao ? est.situacao.valor : 'Aguardando recepção';
    const partida = (((d || {}).partidas || {}).internacionais || [])[0] || {};
    return {
      situacao,
      carregamento: est && est.situacaoCarregamento ? est.situacaoCarregamento.valor : '',
      local: (info.aeroportoDestino && info.aeroportoDestino.descricao) || (est && est.detalhe && est.detalhe.ra ? est.detalhe.ra.valor : ''),
      quando: est ? puCurto(est.dataHoraSituacao) : (partida.dataChegadaReal ? 'voo chegou ' + puCurto(partida.dataChegadaReal) : ''),
      bloqueado: /BLOQ/i.test(bqTxt) && !/SEM_BLOQ|DESBLOQ|NAO_BLOQ|N[ÃA]O BLOQ|SEM BLOQ/i.test(bqTxt),
      pgFrete: String(frete.pendenciaPagamento || '').toUpperCase() === 'S',
      divergencia: !!(est && (est.divergencias || []).length),
      entregue: /entreg/i.test(situacao) || saidas.length > 0
    };
  }
  const puChave = s => s ? [s.situacao, s.bloqueado ? 'B' : '', s.divergencia ? 'D' : '', s.pgFrete ? 'F' : ''].join('|') : '';
  const puTexto = s => s ? s.situacao + (s.bloqueado ? ' · bloqueado' : '') + (s.divergencia ? ' · divergência' : '') : '';
  function puTrava() {
    try { const l = JSON.parse(localStorage.getItem(PU_LOCK) || 'null'); if (l && l.ate > Date.now() && l.aba !== PU_ABA) return false;
      localStorage.setItem(PU_LOCK, JSON.stringify({ aba: PU_ABA, ate: Date.now() + 120000 })); return true; } catch (e) { return true; }
  }
  async function puVolta() {
    if (puRodando) return;
    const L = puJSON('cct_aereo_lista', null);
    if (!L || !L.lista) { puMsg('Ainda não tenho a lista do aéreo: abra o Sigraweb e rode a Triagem do Robô CCT.'); return; }
    if (!puJSON('pu_busca', null)) { puMsg('Falta 1 passo: faça uma consulta em Gerenciar Cargas e abra a carga. Eu aprendo a busca com ela.'); return; }
    if (!puTrava()) { puMsg('Outra aba do Portal já está consultando.'); return; }
    puRodando = true; puDesenhar();
    const guard = puJSON('cct_aereo_sit', {}), mudancas = [], writes = [], agora = Date.now();
    const ids = Object.keys(L.lista).filter(id => !(guard[id] && guard[id].sit && guard[id].sit.entregue));
    let n = 0, sem = 0, erros = 0;
    try {
      for (const id of ids) {
        const p = L.lista[id], g = guard[id] || {};
        puTrava(); puMsg(`Consultando ${p.codigo} · ${p.docCarga} (${++n}/${ids.length})…`);
        try {
          let cid = g.cargaId && g.cargaHawb === p.docCarga ? g.cargaId : await puIdCarga(p.docCarga);
          if (!cid) { sem++; await dorme(1200); continue; }
          const s = puSituacao(await puGet(`${PU_BACK}/carga/${cid}/detalhe`));
          if (puChave(s) !== puChave(g.sit)) {
            if (g.sit && !s.entregue) mudancas.push({ id, codigo: p.codigo, importador: p.importador || '', docCarga: p.docCarga, sitAntes: puTexto(g.sit), sit: s });
            if (GM_getValue('radar_refresh')) writes.push(wUpd('ra_aereo', id, { codigo: p.codigo, docCarga: p.docCarga, importador: p.importador || '', sit: s, sitEm: agora, ativo: !s.entregue }));
          }
          guard[id] = { sit: s, cargaId: String(cid), cargaHawb: p.docCarga, em: agora };
        } catch (e) {
          if (e && e.sessao) { puMsg('A sessão do Portal caiu. Entre de novo com o certificado; o robô continua sozinho depois.'); break; }
          if (e && e.message === 'APRENDER') { GM_deleteValue('pu_busca'); puMsg('Preciso reaprender a busca: faça uma consulta em Gerenciar Cargas.'); break; }
          erros++;
        }
        await dorme(1200);
      }
      Object.keys(guard).forEach(id => { if (!L.lista[id]) delete guard[id]; });   // DUIMP registrada: sai
      GM_setValue('cct_aereo_sit', JSON.stringify(guard));
      if (writes.length) await gravar(writes);
      if (mudancas.length && GM_getValue('radar_refresh')) {
        const d = new Date();
        await gravar([wNovo('ra_email_fila', idAuto(), { tipo: 'cct-aereo', origem: 'portal-unico', enviado: false, data: d.toLocaleDateString('pt-BR'), rodada: `${p2(d.getHours())}:${p2(d.getMinutes())}`,
          chegadas: [], presencas: [], atencao: [], mudancas, criadoEm: Date.now(), criadoPor: GM_getValue('radar_email') || '' })]);
      }
      GM_setValue('pu_ultima', JSON.stringify({ em: Date.now(), txt: `${n} consultados · ${mudancas.length} mudança(s)` + (sem ? ` · ${sem} HAWB não achado(s)` : '') + (erros ? ` · ${erros} erro(s)` : '') }));
      puMsg('Volta concluída.' + (mudancas.length ? ' E-mail das mudanças na fila (sai em até 1 hora).' : ''));
    } catch (e) {
      puMsg(e && e.message === 'LOGIN' ? 'Entre no Radar (abaixo).' : 'Erro: ' + ((e && (e.message || e.status)) || e));
    } finally { puRodando = false; try { localStorage.removeItem(PU_LOCK); } catch (e) { } puDesenhar(); }
  }
  function puMsg(t) { const e = puBox && puBox.querySelector('#pu-msg'); if (e) e.textContent = t; }
  function puDesenhar() {
    if (!puBox) return;
    const b = puJSON('pu_busca', null), u = puJSON('pu_ultima', null), L = puJSON('cct_aereo_lista', null), g = puJSON('cct_aereo_sit', {});
    const nLista = L ? Object.keys(L.lista || {}).length : 0, nBloq = Object.values(g).filter(x => x.sit && x.sit.bloqueado && !x.sit.entregue).length;
    puBox.querySelector('#pu-estado').innerHTML =
      (b ? '<span style="color:#137a3a">✓ Busca aprendida</span>' : '<span style="color:#b45309">Faça 1 consulta em Gerenciar Cargas e abra a carga para eu aprender a busca</span>') +
      '<br><b>' + nLista + '</b> HAWB(s) aéreos na lista' + (L ? ' (do Sigraweb, ' + esc(puCurto(L.em)) + ')' : ' — rode a Triagem no Sigraweb') + (nBloq ? ' · <b style="color:#c62828">' + nBloq + ' bloqueado(s)</b>' : '') +
      '<br>Última volta: ' + (u ? esc(puCurto(u.em) + ' · ' + u.txt) : '—');
    puBox.querySelector('#pu-ir').disabled = puRodando;
    puBox.querySelector('#pu-auto').checked = GM_getValue('pu_auto', true);
    if (puChip) puChip.badge(puRodando ? '…' : (nBloq || ''), puRodando ? '#6425d1' : '#c62828');
  }
  function puRadar(erro) {
    const d = puBox.querySelector('#pu-radar');
    if (GM_getValue('radar_refresh')) {
      d.innerHTML = '<span style="color:#137a3a">✓ Conectado ao Radar como ' + esc(GM_getValue('radar_email') || '') + '</span>';
      return;
    }
    d.innerHTML = '<div style="color:#555;margin-bottom:4px">Entre com o login do Radar Navio/CE (o mesmo vale para a aba do Sigraweb):</div>' +
      '<input id="pu-em" type="email" placeholder="E-mail" style="width:100%;margin-bottom:4px" value="' + esc(GM_getValue('radar_email') || '') + '">' +
      '<input id="pu-pw" type="password" placeholder="Senha" style="width:100%;margin-bottom:4px">' +
      '<button id="pu-ent" style="padding:4px 8px;border:1px solid #c9bdf0;border-radius:6px;background:#f6f3ff;cursor:pointer">Entrar</button> <span style="color:#b42318">' + esc(erro || '') + '</span>';
    d.querySelector('#pu-ent').onclick = async () => { try { await entrar(d.querySelector('#pu-em').value.trim(), d.querySelector('#pu-pw').value); puRadar(); } catch (e) { puRadar('E-mail ou senha inválidos.'); } };
  }
  function puMontar() {
    if (puBox || !document.body) return;
    puBox = document.createElement('div');
    puBox.style.cssText = 'width:330px;background:#fff;border:1px solid #c9bdf0;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:12px Segoe UI,Arial,sans-serif;color:#1f2937';
    puBox.innerHTML =
      '<div id="pu-top" style="background:#6425d1;color:#fff;padding:7px 10px;border-radius:10px 10px 0 0;cursor:pointer"><b>Robô Consultar CCT · Portal Único</b></div>' +
      '<div style="padding:9px 10px;display:grid;gap:7px">' +
      '<div style="color:#555">Situação Atual da carga dos HAWBs aéreos em andamento (lista vinda do Sigraweb). Carga Entregue sai do acompanhamento.</div>' +
      '<div id="pu-estado"></div><div id="pu-msg" style="color:#555;min-height:16px"></div>' +
      '<div style="display:flex;gap:8px;align-items:center"><button id="pu-ir" style="padding:4px 8px;border:1px solid #c9bdf0;border-radius:6px;background:#f6f3ff;cursor:pointer">Consultar agora</button>' +
      '<label style="display:flex;gap:4px;align-items:center"><input id="pu-auto" type="checkbox"> Automático (1×/hora, 7h–19h)</label></div>' +
      '<div id="pu-radar" style="border-top:1px solid #eee;padding-top:6px"></div>' +
      '<div style="color:#777">Deixe esta aba do Portal aberta e logada. Não usa créditos do Claude.</div></div>';
    document.body.appendChild(puBox);
    puChip = aduanaDockBotao({ id: 'consultar-cct', icone: '🔎', rotulo: 'CCT', cor: '#6425d1', ordem: 20, painel: puBox, titulo: 'Robô Consultar CCT · Situação da carga (Portal Único)', aoAbrir: puDesenhar });
    puBox.querySelector('#pu-top').onclick = () => puChip.fechar();
    puBox.querySelector('#pu-ir').onclick = () => puVolta();
    puBox.querySelector('#pu-auto').onchange = e => { GM_setValue('pu_auto', e.target.checked); };
    puRadar(); puDesenhar();
  }

  if (NO_PORTAL) {
    const espera = setInterval(() => { if (document.body) { clearInterval(espera); puMontar(); } }, 1000);
    setInterval(() => {
      if (puRodando || !GM_getValue('pu_auto', true)) return;
      const h = new Date().getHours(); if (h < PU_HORA_INI || h >= PU_HORA_FIM) return;
      const u = puJSON('pu_ultima', null); if (u && Date.now() - u.em < PU_INTERVALO_MIN * 60000) return;
      if (puJSON('pu_busca', null) && puJSON('cct_aereo_lista', null)) puVolta();
    }, 60000);
  } else {
    const espera = setInterval(() => { if (document.body && inj()) { clearInterval(espera); montar(); } }, 1500);
    setInterval(verificarAuto, 60000);
  }

  // para testes (node)
  try { if (typeof module !== 'undefined' && module.exports) module.exports = { puSituacao, puCaminho, puObservar, puChave }; } catch (e) { }
})();