// ==UserScript==
// @name         Sigraweb ⇄ Radar Navio/CE Mercante
// @namespace    https://jefflino7.github.io/radar-navio-ce/
// @version      1.8.4
// @description  Robô: busca sozinho todos os processos marítimos (MI) em andamento até o registro da DUIMP no Sigraweb (navio, CE, BL, previsão, chegada…) e atualiza o Radar Navio/CE Mercante. A CE vai e volta entre os dois sistemas.
// @author       Jefferson Lino
// @match        https://app.sigraweb.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @run-at       document-idle
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/sigraweb-radar-navio-ce.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/sigraweb-radar-navio-ce.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ---------- configuração (pública: a segurança vem do login e das regras do Firestore) ----------
  const FB_KEY = 'AIzaSyCQ2cAMlUIt2c6Re9UZyI8KWBCca8FL9Hc';
  const FB_PROJ = 'aduana-radar-navio';
  // banco trocado (projeto Firebase novo): o login antigo não vale mais, pede de novo
  if (GM_getValue('radar_proj') !== FB_PROJ) { ['radar_refresh', 'radar_ultima', 'radar_ultima_inc', 'radar_ultima_full', 'sc_cache', 'sc_atual', 'sc_ultimo'].forEach(k => GM_deleteValue(k)); GM_setValue('radar_proj', FB_PROJ); }
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const RADAR_URL = 'https://jefflino7.github.io/radar-navio-ce/';
  const INTERVALO_AUTO_MIN = 30;
  const PERIODO_LISTA = 'Ultimos 6 meses';      // processos criados nesse período
  const COMPLETA_A_CADA_H = 20;                 // uma varredura completa por dia; nas outras, só o que mudou
  const REGISTRADO = ['Registrado', 'RegistradoOutroSistema'];
  // fora do Radar: DUIMP/DI registrada, ou já desembaraçado/parametrizado/entregue (registro não atualizado no Sigraweb)
  const finalizado = it => REGISTRADO.includes(it.opStatusRegistro) || /desembara|entreg/i.test(it.status || '') ||
    /parametriz|desembara|sa[ií]da de carga|entregue|solicitado fechamento/i.test(it.ultimoEvento || '');
  const W = unsafeWindow;

  // ---------- utilidades ----------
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

  // ---------- leitura do Sigraweb (sessão do próprio usuário) ----------
  const ng = () => W.angular && W.angular.element(W.document.body).injector();
  function listaDaTela() {
    const tr = W.document.querySelector('tr[ng-repeat*="in lista"],tr[data-ng-repeat*="in lista"]');
    if (!tr) return null;
    let sc = W.angular.element(tr).scope();
    while (sc && !sc.lista) sc = sc.$parent;
    return sc ? sc.lista : null;
  }
  const ehMaritimo = it => /^MI/i.test(it.codigo || '') || (it.modal && /mar/i.test(it.modal.nome || ''));
  // lista de processos do Sigraweb, da alteração mais recente para a mais antiga; para quando chegar em `desde`
  async function listarSigraweb(empId, desde, aoAvancar) {
    const http = ng().get('$http'); const out = [];
    for (let pg = 0; pg < 80; pg++) {
      aoAvancar && aoAvancar(`Lendo a lista do Sigraweb (página ${pg + 1})…`);
      const r = await http.post(W.options.api.base_url + `/empresa/${empId}/importacao/relatorios/preview?pagina=${pg}`,
        [{ campo: 'dtCriacao', operacao: PERIODO_LISTA, valores: [] }, { campo: 'dtModificacao', operacao: 'ordem', valores: ['decrescente'] }]);
      const c = (r.data && r.data.content) || [];
      let fim = c.length < 50;
      for (const it of c) { if (desde && (ms(it.dtModificacao) || 0) < desde) { fim = true; break; } out.push(it); }
      if (fim) break;
      await sleep(250);
    }
    return out;
  }
  async function idsAtivosNoRadar() {   // só na varredura completa
    const ids = new Set(); let tk = '';
    do {
      const r = await gm('GET', `${FS}/ra_processos?pageSize=300&mask.fieldPaths=encerrado${tk ? '&pageToken=' + encodeURIComponent(tk) : ''}`, null, { Authorization: 'Bearer ' + await token() });
      for (const d of (r && r.documents) || []) { const enc = d.fields && d.fields.encerrado && d.fields.encerrado.booleanValue; if (!enc) ids.add(d.name.split('/').pop()); }
      tk = r && r.nextPageToken;
    } while (tk);
    return ids;
  }
  async function lerProcesso(empId, id) {
    const http = ng().get('$http');
    const r = await http.get(W.options.api.base_url + `/empresa/${empId}/importacao/${id}`);
    return r.data;
  }

  // ---------- CE: Radar → Sigraweb (grava no campo CE Mercante do processo) ----------
  async function ceParaGravar() {   // processos do Radar com CE que falta no Sigraweb
    const r = await gm('POST', `${FS}:runQuery`, { structuredQuery: {
      from: [{ collectionId: 'ra_processos' }],
      where: { fieldFilter: { field: { fieldPath: 'cePendenteSigraweb' }, op: 'EQUAL', value: { booleanValue: true } } },
      select: { fields: ['codigo', 'idSigra', 'ceMercante', 'encerrado'].map(f => ({ fieldPath: f })) }, limit: 50 } }, { Authorization: 'Bearer ' + await token() });
    return (r || []).filter(x => x.document).map(x => {
      const f = Object.fromEntries(Object.entries(x.document.fields || {}).map(([k, v]) => [k, fromFS(v)]));
      return { docId: x.document.name.split('/').pop(), cod: f.codigo, id: f.idSigra, ce: ceValida(f.ceMercante), encerrado: f.encerrado };
    }).filter(x => x.id && x.ce && !x.encerrado);
  }
  // grava uma CE no Sigraweb pela própria função "Salvar" do Sigraweb. Só grava com o campo vazio ou "0";
  // CE diferente nunca é sobrescrita; processo aberto na tela fica para depois (para não atrapalhar quem está editando).
  async function gravarCe(item, emp) {
    const inj = ng(); const PS = inj.get('ProcessoService');
    const aberto = PS.getProcesso && PS.getProcesso();
    if (aberto && String(aberto.id) === String(item.id)) return { st: 'aberto' };
    try {
      // carrega do jeito que a tela do processo carrega (mesmo objeto que o botão Salvar envia)
      const p = await PS.carregaProcesso(item.id, true);
      if (p.opStatusRegistro && p.opStatusRegistro !== 'Pendente') return { st: 'registrado' };
      const atual = ceValida(p.ceMercante);
      if (atual === item.ce) return { st: 'ja' };
      if (atual) return { st: 'diferente', atual };
      p.ceMercante = item.ce;
      let P = await PS.salvarProcesso(p);
      // igual ao botão "Consultar": CCT Marítimo pelo próprio Sigraweb, depois Salvar
      let cct = '';
      try { cct = await consultarCct(inj, PS, P); } catch (e) { cct = 'falhou: ' + (e && e.message || e); }
      const conf = ceValida((await lerProcesso(emp, item.id)).ceMercante);   // confere relendo
      return conf === item.ce ? { st: 'gravado', cct } : { st: 'falhou' };
    } finally { PS.setProcesso(aberto); }
  }
  async function consultarCct(inj, PS, g) {
    const US = inj.get('UserService');
    const t = await PS.consultarCCTMaritimo(g);
    let q = null;
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      q = await US._consultaTarefa(t);
      if (q.progresso === -1) throw new Error(q.status || 'erro no CCT');
      if (q.extra && String(q.extra).includes('generateCaptcher')) throw new Error('o Sigraweb pediu captcha; consulte pela tela');
      if (q.progresso >= 100) break;
    }
    if (!q || q.progresso < 100) throw new Error('consulta do CCT demorou');
    const c = W.JSOG.parse(q.extra).processo;
    // mesmas regras de preenchimento da tela do Sigraweb (consultarCCTMaritimo)
    for (const k of ['dtModificacao', 'tipoConhecimento', 'docCarga', 'modal', 'dtEmbarque', 'dtChegadaBrasil', 'ceMercante', 'localEmbarque', 'paisTransportador', 'pesoBruto', 'pesoLiquido']) if (c[k] != null) g[k] = c[k];
    // URF de chegada/despacho e Recinto NÃO são mexidos pelo robô (1.8.4): ficam como o operacional preencheu.
    // O recinto do CCT é onde a carga foi descarregada, que pode ser diferente do recinto de despacho (DTA, redestinação).
    if (c.paisProcedencia) g.paisProcedencia = c.paisProcedencia;
    if (!g.dtChegadaLocalDespacho) g.dtChegadaLocalDespacho = c.dtChegadaLocalDespacho;
    const d = g.cctMaritimo, trocou = !!(d && d.numero && c.cctMaritimo && c.cctMaritimo.numero != d.numero);
    if (c.cctMaritimo != null) g.cctMaritimo = c.cctMaritimo;
    const f = g.containers;
    if (c.containers && c.containers.length && (!f || !f.length)) { g.containers = c.containers; g.operacaoTransporte = 'Container'; }
    else if (trocou && c.containers && c.containers.length) g.containers = c.containers.map(a => f.filter(b => b.id == a.id)[0] || a).concat(f.filter(a => !a.id));
    if (g.impTipoServico === 'DUIMP') { if (c.volumes && c.volumes.length) g.volumes = c.volumes; if (c.vlFreteExt != null) g.vlFreteExt = c.vlFreteExt; }
    if (c.cctMaritimo && c.cctMaritimo.moedaFrete) g.moedaFrete = c.cctMaritimo.moedaFrete;
    await PS.salvarProcesso(g);
    return 'ok';
  }
  // Chave geral da gravação de CE no Sigraweb (true = desligada para todos).
  const CE_NO_SIGRAWEB_DESATIVADO = false;   // reativado em 30/12/2026 (1.8.4), sem mexer em Recinto/URF
  async function gravarCes(lista, aoAvancar) {
    if (CE_NO_SIGRAWEB_DESATIVADO) return { gravadas: [], pulados: [], erros: [] };
    const emp = GM_getValue('sig_emp') || 106827, agora = Date.now(), quem = 'Script Sigraweb (' + (GM_getValue('radar_email') || '') + ')';
    const res = { gravadas: [], pulados: [], erros: [] }, writes = [];
    for (const it of lista) {
      aoAvancar && aoAvancar(`Gravando a CE de ${it.cod} no Sigraweb…`);
      let r; try { r = await gravarCe(it, emp); } catch (e) { r = { st: 'falhou' }; console.warn('[Radar Navio/CE] gravar CE', it.cod, e); }
      if (r.st === 'gravado' || r.st === 'ja') {
        writes.push(wUpd('ra_processos', it.docId, { cePendenteSigraweb: false, ceGravadaSigrawebEm: agora, atualizadoEm: agora, atualizadoPor: quem }));
        if (r.st === 'gravado') {
          res.gravadas.push(it);
          it.cct = r.cct;
          writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'CE gravada no Sigraweb pelo robô', processo: it.cod, detalhe: it.ce + (r.cct === 'ok' ? ' · CCT consultado e salvo' : ' · CCT não consultado: ' + r.cct), em: agora }));
          writes.push(wNovo('ra_alertas', norm(`cesg-${it.cod}-${it.ce}`).slice(0, 300), { tipo: 'ce', titulo: 'CE gravada no Sigraweb', processo: it.cod, navio: '', detalhe: `CE ${it.ce} gravada no Sigraweb pelo robô${r.cct === 'ok' ? ' e CCT Marítimo consultado (dados de transporte e carga preenchidos)' : ''}`, gravidade: 'ok', requerAprovacao: false, aprovado: null, aplicado: false, status: 'novo', criadoEm: agora, de: null, para: null }));
        }
      } else if (r.st === 'diferente') {
        res.pulados.push({ ...it, motivo: `Sigraweb já tem outra CE (${r.atual})` });
        writes.push(wNovo('ra_alertas', norm(`cediv-${it.cod}-${r.atual}-${it.ce}`).slice(0, 300), { tipo: 'pendencia', titulo: 'CE diferente entre Sigraweb e Radar', processo: it.cod, navio: '', detalhe: `Sigraweb ${r.atual} × Radar ${it.ce}. Nada foi sobrescrito: confira e corrija um dos dois.`, gravidade: 'erro', requerAprovacao: false, aprovado: null, aplicado: false, status: 'novo', criadoEm: agora, de: null, para: null }));
      } else if (r.st === 'passou') {
        writes.push(wUpd('ra_alertas', al.docId, { aplicado: true, aplicadoEm: agora, obsAplicacao: 'previsão já passou e o navio não chegou; confira a nova previsão' }));
        res.pulados.push({ ...al, motivo: 'previsão já passou (' + fmt(al.para) + ')' });
      } else if (r.st === 'fora') {
        writes.push(wUpd('ra_alertas', al.docId, { aplicado: true, aplicadoEm: agora, obsAplicacao: 'processo já saiu do Radar (DUIMP registrada)' }));
        res.pulados.push({ ...al, motivo: 'processo já saiu do Radar' });
      } else if (r.st === 'aberto') res.pulados.push({ ...it, motivo: 'processo aberto na tela agora; grava na próxima rodada' });
      else if (r.st === 'registrado') res.pulados.push({ ...it, motivo: 'DUIMP já registrada' });
      else res.erros.push(it);
      await sleep(500);
    }
    if (writes.length) await gravar(writes);
    return res;
  }
  // ---------- ETA: Radar → Sigraweb (Previsão de Chegada) ----------
  // Aprovadas no painel sempre; com "automático" ligado, também as do Semafórico/Porto ainda não decididas (recusadas nunca).
  async function etaParaGravar() {
    const ler = async tipo => {
      const r = await gm('POST', `${FS}:runQuery`, { structuredQuery: {
        from: [{ collectionId: 'ra_alertas' }],
        where: { compositeFilter: { op: 'AND', filters: [
          { fieldFilter: { field: { fieldPath: 'tipo' }, op: 'EQUAL', value: { stringValue: tipo } } },
          { fieldFilter: { field: { fieldPath: 'aplicado' }, op: 'EQUAL', value: { booleanValue: false } } }] } }, limit: 500 } }, { Authorization: 'Bearer ' + await token() });
      return (r || []).filter(x => x.document).map(x => ({ docId: x.document.name.split('/').pop(), ...Object.fromEntries(Object.entries(x.document.fields || {}).map(([k, v]) => [k, fromFS(v)])) }));
    };
    const auto = GM_getValue('radar_eta_auto', true);
    const todos = [...await ler('eta'), ...await ler('divergencia')].filter(a => a.para && a.processo).sort((a, b) => (a.criadoEm || 0) - (b.criadoEm || 0));
    // por processo vale só a alteração mais recente; as anteriores ficam como substituídas
    const ult = {}; todos.forEach(a => { ult[a.processo] = a; });
    const ok = a => a.aprovado === true || (auto && a.tipo === 'eta' && a.aprovado == null && a.status !== 'resolvido');
    const aplicar = Object.values(ult).filter(ok), subs = todos.filter(a => ult[a.processo] !== a);
    aplicar.subs = subs; return aplicar;
  }
  async function procRadar(cod) {
    const r = await gm('POST', `${FS}:runQuery`, { structuredQuery: {
      from: [{ collectionId: 'ra_processos' }],
      where: { fieldFilter: { field: { fieldPath: 'codigo' }, op: 'EQUAL', value: { stringValue: cod } } }, limit: 1 } }, { Authorization: 'Bearer ' + await token() });
    const d = (r || []).find(x => x.document); if (!d) return null;
    return { docId: d.document.name.split('/').pop(), ...Object.fromEntries(Object.entries(d.document.fields || {}).map(([k, v]) => [k, fromFS(v)])) };
  }
  const isoSigra = t => (W.moment ? W.moment(t).utc().format('YYYY-MM-DDTHH:mm:ss.SSS[+0000]') : new Date(t).toISOString().replace('Z', '+0000'));
  async function gravarEta(al, emp) {
    const pr = await procRadar(al.processo); if (!pr || !pr.idSigra) return { st: 'semid' };
    if (pr.encerrado) return { st: 'fora' };
    const inj = ng(); const PS = inj.get('ProcessoService');
    const aberto = PS.getProcesso && PS.getProcesso();
    if (aberto && String(aberto.id) === String(pr.idSigra)) return { st: 'aberto' };
    try {
      const p = await PS.carregaProcesso(pr.idSigra, true);
      if (p.dtChegadaBrasil) return { st: 'chegou' };
      if (al.para < Date.now() - 2 * 86400000) return { st: 'passou' };
      const atual = ms(p.dtPrevisaoChegada);
      if (atual && Math.abs(atual - al.para) < 60000) return { st: 'ja' };
      p.dtPrevisaoChegada = isoSigra(al.para);
      await PS.salvarProcesso(p);
      const conf = ms((await lerProcesso(emp, pr.idSigra)).dtPrevisaoChegada);   // confere relendo
      return conf && Math.abs(conf - al.para) < 60000 ? { st: 'gravado', antes: atual } : { st: 'falhou' };
    } finally { PS.setProcesso(aberto); }
  }
  async function gravarEtas(lista, aoAvancar) {
    const emp = GM_getValue('sig_emp') || 106827, agora = Date.now(), quem = 'Script Sigraweb (' + (GM_getValue('radar_email') || '') + ')';
    const res = { gravadas: [], pulados: [], erros: [] }, writes = [];
    (lista.subs || []).forEach(al => writes.push(wUpd('ra_alertas', al.docId, { aplicado: true, aplicadoEm: agora, obsAplicacao: 'substituída por uma previsão mais nova' })));
    for (const al of lista.slice(0, 30)) {
      aoAvancar && aoAvancar(`Gravando a previsão de chegada de ${al.processo} no Sigraweb…`);
      let r; try { r = await gravarEta(al, emp); } catch (e) { r = { st: 'falhou' }; console.warn('[Radar Navio/CE] gravar ETA', al.processo, e); }
      const auto = al.aprovado !== true;
      if (r.st === 'gravado' || r.st === 'ja') {
        writes.push(wUpd('ra_alertas', al.docId, { aplicado: true, aplicadoEm: agora, aguardandoEscrita: false, ...(auto ? { aprovado: true, aprovadoPor: 'automático (robô)', aprovadoEm: agora } : {}) }));
        if (r.st === 'gravado') {
          res.gravadas.push(al);
          writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'Previsão de Chegada atualizada no Sigraweb', processo: al.processo, detalhe: `${fmt(r.antes || al.de)} → ${fmt(al.para)} (${auto ? 'automático, fonte ' + (al.fonte || '—') : 'aprovado por ' + (al.aprovadoPor || '?')})`, em: agora }));
        }
      } else if (r.st === 'chegou') {
        writes.push(wUpd('ra_alertas', al.docId, { aplicado: true, aplicadoEm: agora, obsAplicacao: 'navio já chegou; previsão não alterada' }));
        res.pulados.push({ ...al, motivo: 'navio já chegou' });
      } else if (r.st === 'aberto') res.pulados.push({ ...al, motivo: 'processo aberto na tela agora; grava na próxima rodada' });
      else if (r.st === 'semid') { writes.push(wUpd('ra_alertas', al.docId, { erroAplicacao: 'Processo sem ID do Sigraweb no Radar' })); res.erros.push(al); }
      else { writes.push(wUpd('ra_alertas', al.docId, { erroAplicacao: 'Sigraweb não confirmou a gravação' })); res.erros.push(al); }
      await sleep(500);
    }
    if (writes.length) await gravar(writes);
    return res;
  }
  if (W.__RNCE_TESTE) W.__rnce = { etaParaGravar, gravarEtas };
  const resumoEta = r => (r.gravadas.length ? `<p class="ok">✓ Previsão de chegada gravada no Sigraweb: ${r.gravadas.map(x => esc(x.processo) + ' (' + fmt(x.para) + ')').join(', ')}</p>` : '')
    + (r.pulados.length ? `<p class="at">Previsão não gravada: ${r.pulados.map(x => esc(x.processo) + ' — ' + esc(x.motivo)).join('; ')}</p>` : '')
    + (r.erros.length ? `<p class="er">Falha ao gravar a previsão: ${r.erros.map(x => esc(x.processo)).join(', ')}</p>` : '');
  const resumoCe = r => (r.gravadas.length ? `<p class="ok">✓ CE gravada no Sigraweb: ${r.gravadas.map(x => esc(x.cod) + ' (' + esc(x.ce) + (x.cct === 'ok' ? ' + CCT consultado' : '') + ')').join(', ')}</p>` + (r.gravadas.some(x => x.cct && x.cct !== 'ok') ? `<p class="at">CCT não consultado em: ${r.gravadas.filter(x => x.cct && x.cct !== 'ok').map(x => esc(x.cod) + ' (' + esc(x.cct) + ')').join('; ')} — use o botão Consultar na tela.</p>` : '') : '')
    + (r.pulados.length ? `<p class="at">Não gravadas: ${r.pulados.map(x => esc(x.cod) + ' — ' + esc(x.motivo)).join('; ')}</p>` : '')
    + (r.erros.length ? `<p class="er">Falha ao gravar: ${r.erros.map(x => esc(x.cod)).join(', ')}</p>` : '');
  async function telaCes() {
    const r = pn.querySelector('#rnce-res'); if (r) r.innerHTML = '<p class="nt">Procurando no Radar as CE que faltam no Sigraweb…</p>';
    try {
      const l = await ceParaGravar();
      r.innerHTML = l.length ? `<p><b>CE no Radar que faltam no Sigraweb (${l.length}):</b></p><ul>${l.map(x => `<li>${esc(x.cod)} — <b>${esc(x.ce)}</b> <button class="b b2" data-cegravar="${esc(x.docId)}">Gravar + Consultar no Sigraweb</button></li>`).join('')}</ul>
        ${l.length > 1 ? '<button class="b" id="rnce-gtodas">Gravar + Consultar todas</button>' : ''}<p class="nt">Grava a CE (só com o campo vazio ou "0"; CE diferente nunca é sobrescrita), consulta o CCT Marítimo como o botão Consultar e salva.</p>` : '<p class="ok">Nenhuma CE do Radar faltando no Sigraweb ✓</p>';
      r.querySelectorAll('[data-cegravar]').forEach(b => b.onclick = async () => { const it = l.find(x => x.docId === b.dataset.cegravar); r.innerHTML = resumoCe(await gravarCes([it], prog)); });
      const t = r.querySelector('#rnce-gtodas'); if (t) t.onclick = async () => { r.innerHTML = resumoCe(await gravarCes(l, prog)); };
    } catch (e) { tratarErro(e); }
  }

  // ---------- regras de sincronização ----------
  function montar(p, ex, agora, writes, rel) {
    const cod = String(p.codigo || '').toUpperCase();
    const id = norm(cod);
    const navio = String(p.nomeVeiculo || '').trim().toUpperCase();
    const ceSg = ceValida(p.ceMercante), ceRa = ceValida(ex && ex.ceMercante);
    const prev = ms(p.dtPrevisaoChegada);
    const imp = p.parceiro || {};
    const d = {
      codigo: cod, idSigra: String(p.id), importador: imp.razaoSocial || (ex && ex.importador) || '',
      sigra: { nomeVeiculo: navio, ceMercante: ceSg, docCarga: p.docCarga || '', dtPrevisaoChegada: prev, status: p.status || '', lidoEm: agora },
      sigraLidoEm: agora, atualizadoEm: agora, atualizadoPor: 'Script Sigraweb (' + (GM_getValue('radar_email') || '') + ')'
    };
    if (imp.cnpj) d.cnpj = cnpjFmt(imp.cnpj);
    const an = p.analistaDespachante;   // só nome e e-mail do analista
    if (an && typeof an === 'object' && (an.nome || an.email)) { d.responsavelNome = an.nome || ''; d.responsavelEmail = String(an.email || '').toLowerCase(); }
    const bl = blValido(p.docCarga); if (bl) { d.docCarga = bl; if (!ex || !ex.bl) d.bl = bl; }
    if (p.localEmbarque) d.localEmbarque = String(p.localEmbarque);
    if (Array.isArray(p.containers) && p.containers.length) d.conteineres = p.containers.map(c => c.numero || c).filter(Boolean).join(', ');
    if (p.recinto) d.recinto = typeof p.recinto === 'object' ? [p.recinto.codigo, p.recinto.nome].filter(Boolean).join(' – ') : String(p.recinto);
    for (const [a, b] of [['dtEmbarque', 'dtEmbarque'], ['dtChegadaBrasil', 'dtChegadaBrasil'], ['dtLiberacaoMarinhaMercante', 'dtMarinhaMercante'], ['dtPresencaCarga', 'dtPresencaCarga'], ['dtRegistro', 'dtRegistro']]) {
      const v = ms(p[a]); if (v) d[b] = v;
    }
    // AFRMM (Marinha Mercante) pelo CCT Marítimo do Sigraweb
    const cct = p.cctMaritimo;
    if (cct && typeof cct === 'object' && (cct.vlAfrmmDevido != null || cct.afrmmQuitado != null)) {
      d.afrmmDevido = Number(cct.vlAfrmmDevido) || 0; d.afrmmPago = Number(cct.vlAfrmmPago) || 0;
      d.afrmmQuitado = !!cct.afrmmQuitado; d.cctBloqueio = !!cct.bloqueioAtivo;
    }
    if (p.cancelado || p.dtEncerramento) d.encerrado = true;
    // navio: Sigraweb preenche se o Radar não tem; se forem diferentes, vira pendência (possível transbordo)
    if (navio && !(ex && ex.navio)) d.navio = navio;
    else if (navio && ex && ex.navio && norm(ex.navio) !== norm(navio))
      rel.alertas.push({ chave: `navdiv-${cod}-${navio}`, a: { tipo: 'pendencia', titulo: 'Navio diferente entre Sigraweb e Radar', processo: cod, navio, detalhe: `Sigraweb: ${navio} · Radar: ${ex.navio} (possível transbordo). Confira e corrija.`, gravidade: 'atencao' } });
    // previsão: entra como ETA só se o Radar ainda não tem (o Robô Porto de Santos cuida das mudanças)
    if (prev && !(ex && ex.etaAtual)) { d.etaAtual = prev; d.etaInicial = (ex && ex.etaInicial) || prev; d.etaFonte = 'Sigraweb'; }
    // CE nos dois sentidos
    if (ceSg && !ceRa) {
      d.ceMercante = ceSg; d.ceLocalizadaEm = agora; d.cePendenteSigraweb = false;
      rel.ceTrazidas.push(cod);
      if (ex) rel.alertas.push({ chave: `ce-${cod}-${ceSg}`, a: { tipo: 'ce', titulo: 'CE Mercante localizada', processo: cod, navio, detalhe: `CE ${ceSg} preenchida no Sigraweb`, gravidade: 'ok' } });
      if (ex) rel.hist.push({ acao: 'CE Mercante localizada (Sigraweb → Radar)', processo: cod, detalhe: ceSg });
    } else if (ceRa && !ceSg) {
      d.cePendenteSigraweb = true;
      rel.ceFaltaSigraweb.push({ cod, ce: ceRa, id: p.id });
    } else if (ceRa && ceSg && ceRa !== ceSg) {
      rel.alertas.push({ chave: `cediv-${cod}-${ceSg}-${ceRa}`, a: { tipo: 'pendencia', titulo: 'CE diferente entre Sigraweb e Radar', processo: cod, navio, detalhe: `Sigraweb ${ceSg} × Radar ${ceRa}. Confira e corrija um dos dois.`, gravidade: 'erro' } });
    } else if (ceRa && ceSg) d.cePendenteSigraweb = false;
    if (!ex) { rel.novos.push(cod); rel.hist.push({ acao: 'processo trazido do Sigraweb', processo: cod, detalhe: navio || '' }); }
    writes.push(wUpd('ra_processos', id, d));
  }

  async function sincronizar(processos, aoAvancar, registrados) {
    const agora = Date.now();
    const rel = { lidos: 0, novos: [], ceTrazidas: [], ceFaltaSigraweb: [], alertas: [], hist: [], erros: [], saiu: [] };
    const nomes = processos.map(p => nome('ra_processos', norm(p.codigo)));
    const exist = await lerDocs(nomes);
    const writes = [];
    for (const p of processos) { montar(p, exist[nome('ra_processos', norm(p.codigo))], agora, writes, rel); rel.lidos++; }
    // alertas sem duplicar (mesma chave = mesmo documento)
    if (rel.alertas.length) {
      const ids = rel.alertas.map(x => norm(x.chave).slice(0, 300));
      const ja = await lerDocs(ids.map(i => nome('ra_alertas', i)));
      rel.alertas.forEach((x, i) => { if (!ja[nome('ra_alertas', ids[i])]) writes.push(wNovo('ra_alertas', ids[i], { ...x.a, requerAprovacao: false, aprovado: null, aplicado: false, status: 'novo', criadoEm: agora, de: null, para: null, fonte: 'Sigraweb' })); });
    }
    // DUIMP registrada: o processo sai do Radar
    for (const it of registrados || []) {
      const cod = String(it.codigo || '').toUpperCase();
      writes.push(wUpd('ra_processos', norm(cod), { encerrado: true, encerradoMotivo: REGISTRADO.includes(it.opStatusRegistro) ? 'DUIMP registrada' : 'Desembaraçado/entregue no Sigraweb', encerradoEm: agora, dtRegistro: ms(it.dtUltimoEnvioDuimp) || agora }));
      rel.saiu.push(cod); rel.hist.push({ acao: 'DUIMP registrada — processo saiu do Radar', processo: cod, detalhe: '' });
    }
    if (rel.novos.length > 20) rel.hist = rel.hist.filter(h => h.acao !== 'processo trazido do Sigraweb');
    const quem = 'Script Sigraweb (' + (GM_getValue('radar_email') || '') + ')';
    rel.hist.forEach(h => writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', ...h, em: agora })));
    writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'sincronizou com o Sigraweb', processo: '', detalhe: `${rel.lidos} processos · ${rel.novos.length} novos · ${rel.ceTrazidas.length} CE trazidas · ${rel.saiu.length} saíram (DUIMP registrada)`, em: agora }));
    aoAvancar && aoAvancar('Gravando no Radar…');
    if (writes.length) await gravar(writes);
    GM_setValue('radar_ultima', agora);
    return rel;
  }

  // ---------- interface ----------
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

  const css = `#rnce{position:fixed;left:14px;bottom:14px;z-index:99999;font:14px/1.45 system-ui,Segoe UI,sans-serif;color:#0a2540}
  #rnce .bt{background:#0a2540;color:#fff;border:0;border-radius:22px;padding:10px 16px;font-weight:600;cursor:pointer;box-shadow:0 6px 18px #0a254040}
  #rnce .pn{display:none;position:absolute;left:0;bottom:52px;width:380px;max-height:70vh;overflow:auto;background:#fff;border:1px solid #d5dfea;border-radius:12px;padding:14px;box-shadow:0 18px 40px #0a254033}
  #rnce.open .pn{display:block}#rnce h3{margin:0 0 8px;font-size:16px}#rnce .nt{color:#526a85;font-size:12px}
  #rnce input{width:100%;box-sizing:border-box;margin:4px 0;padding:8px;border:1px solid #bfcddc;border-radius:8px;font-size:14px}
  #rnce .b{background:#0b74c4;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:600;cursor:pointer;margin:6px 6px 0 0}
  #rnce .b2{background:#fff;color:#0a2540;border:1px solid #bfcddc}#rnce .ok{color:#15803d}#rnce .er{color:#d92d63}
  #rnce ul{padding-left:18px;margin:6px 0}#rnce label.ck{display:flex;gap:6px;align-items:center;margin-top:8px;font-size:13px}#rnce label.ck input{width:auto;margin:0}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const box = document.createElement('div'); box.id = 'rnce';
  box.innerHTML = `<div class="pn" id="rnce-pn"></div>`;
  document.body.appendChild(box);
  const pn = box.querySelector('#rnce-pn');
  // botão na Barra de Robôs Aduana (junto com os outros robôs, sem sobrepor)
  const chip = aduanaDockBotao({ id: 'radar-navio', icone: '⇄', rotulo: 'Radar Navio/CE', cor: '#0a2540', ordem: 10, painel: box.querySelector('#rnce-pn'), titulo: 'Sincronizar com o Radar Navio/CE Mercante', aoAbrir: () => tela() });

  let ultimo = null;
  function tela(msg) {
    const logado = !!GM_getValue('radar_refresh');
    if (!logado) {
      pn.innerHTML = `<h3>Entrar no Radar Navio/CE</h3><p class="nt">Use o mesmo e-mail e senha do painel do Radar. A senha não fica guardada.</p>
      <input id="rnce-em" type="email" placeholder="E-mail" value="${esc(GM_getValue('radar_email') || '')}"><input id="rnce-pw" type="password" placeholder="Senha">
      <button class="b" id="rnce-ent">Entrar</button><p id="rnce-msg" class="er">${esc(msg || '')}</p>`;
      pn.querySelector('#rnce-ent').onclick = async () => {
        try { await entrar(pn.querySelector('#rnce-em').value.trim(), pn.querySelector('#rnce-pw').value); tela(); }
        catch (e) { tela('E-mail ou senha inválidos.'); }
      };
      return;
    }
    const naLista = false;
    const m = location.hash.match(/#\/importacao\/(\d+)/);
    const auto = GM_getValue('radar_auto', false);
    pn.innerHTML = `<h3>Radar Navio/CE Mercante</h3><p class="nt">Conectado como ${esc(GM_getValue('radar_email') || '')} · última sincronização ${fmt(GM_getValue('radar_ultima'))}</p>
      <button class="b" id="rnce-st">Sincronizar agora — todos os MI em andamento</button>
      <p class="nt">Traz os processos marítimos até o registro da DUIMP. Registrou a DUIMP, o processo sai do Radar.</p>
      ${m ? '<button class="b" id="rnce-sp">Sincronizar este processo</button>' : ''}
      <label class="ck"><input type="checkbox" id="rnce-auto" ${auto ? 'checked' : ''}> Robô ligado: sincronizar sozinho a cada ${INTERVALO_AUTO_MIN} min (com o Sigraweb aberto em qualquer tela)</label>
      ${CE_NO_SIGRAWEB_DESATIVADO ? '<p class="nt">Gravação de CE no Sigraweb desativada: a CE é preenchida à mão pelo responsável.</p>' : `<button class="b b2" id="rnce-ces" style="margin-top:6px">CE do Radar que faltam no Sigraweb</button>
      <label class="ck"><input type="checkbox" id="rnce-gce" ${GM_getValue('radar_gravar_ce', false) ? 'checked' : ''}> Gravar sozinho a CE no Sigraweb (junto com o robô)</label>`}
      <label class="ck"><input type="checkbox" id="rnce-geta" ${GM_getValue('radar_gravar_eta', true) ? 'checked' : ''}> Gravar sozinho a Previsão de Chegada no Sigraweb</label>
      <label class="ck" style="margin-left:18px"><input type="checkbox" id="rnce-etaauto" ${GM_getValue('radar_eta_auto', true) ? 'checked' : ''}> Sem esperar aprovação (alterações do Semafórico/Porto). Desmarcado: só as aprovadas no Radar</label>
      <button class="b b2" id="rnce-etas" style="margin-top:6px">Previsões para gravar agora</button>
      <div id="rnce-res">${msg || (ultimo ? resumo(ultimo) : '')}</div>
      <p class="nt"><a href="${RADAR_URL}" target="_blank" rel="noopener">Abrir o Radar</a> · <a href="#" id="rnce-sair">Sair do Radar</a></p>`;
    pn.querySelector('#rnce-auto').onchange = e => GM_setValue('radar_auto', e.target.checked);
    if (!CE_NO_SIGRAWEB_DESATIVADO) pn.querySelector('#rnce-gce').onchange = e => GM_setValue('radar_gravar_ce', e.target.checked);
    pn.querySelector('#rnce-geta').onchange = e => GM_setValue('radar_gravar_eta', e.target.checked);
    pn.querySelector('#rnce-etaauto').onchange = e => GM_setValue('radar_eta_auto', e.target.checked);
    pn.querySelector('#rnce-etas').onclick = async () => { const r = pn.querySelector('#rnce-res'); r.innerHTML = '<p class="nt">Procurando previsões para gravar…</p>'; try { const l = await etaParaGravar(); r.innerHTML = (l.length || l.subs.length) ? (resumoEta(await gravarEtas(l, prog)) || `<p class="ok">${l.subs.length} alterações antigas marcadas como substituídas ✓</p>`) : '<p class="ok">Nenhuma previsão de chegada pendente ✓</p>'; } catch (e) { tratarErro(e); } };
    if (!CE_NO_SIGRAWEB_DESATIVADO) pn.querySelector('#rnce-ces').onclick = () => telaCes();
    pn.querySelector('#rnce-sair').onclick = e => { e.preventDefault(); GM_deleteValue('radar_refresh'); idToken = null; tela(); };
    pn.querySelector('#rnce-st').onclick = () => rodarTudo(false, true);
    if (m) pn.querySelector('#rnce-sp').onclick = () => rodarProcesso(m[1]);
    pn.querySelectorAll('[data-cecopy]').forEach(b => b.onclick = () => navigator.clipboard.writeText(b.dataset.cecopy));
    pn.querySelectorAll('[data-cefill]').forEach(b => b.onclick = () => preencherCe(b.dataset.cefill));
  }
  function resumo(r) {
    const falta = r.ceFaltaSigraweb.map(x => `<li>${esc(x.cod)} — CE <b>${esc(x.ce)}</b> <button class="b b2" data-cecopy="${esc(x.ce)}">Copiar</button>${location.hash.includes('/' + x.id) ? ` <button class="b" data-cefill="${esc(x.ce)}">Pôr no campo CE</button>` : ` <a href="#/importacao/${esc(x.id)}">abrir</a>`}</li>`).join('');
    return `<p class="ok">✓ ${r.lidos} processos sincronizados · ${r.novos.length} novos no Radar · ${r.ceTrazidas.length} CE trazidas do Sigraweb · ${(r.saiu || []).length} saíram (DUIMP registrada) · ${r.alertas.length} avisos</p>
      ${falta ? `<p><b>CE que estão no Radar e faltam no Sigraweb:</b></p><ul>${falta}</ul><p class="nt">Use "CE do Radar que faltam no Sigraweb" para gravar, ou ligue "Gravar sozinho a CE no Sigraweb".</p>` : ''}
      ${r.erros.length ? `<p class="er">Falharam: ${esc(r.erros.join(', '))}</p>` : ''}${r.etas ? resumoEta(r.etas) : ''}${r.ces ? resumoCe(r.ces) : ''}`;
  }
  const prog = t => { const r = pn.querySelector('#rnce-res'); if (r) r.innerHTML = `<p class="nt">${esc(t)}</p>`; };
  async function rodarLista(silencioso) {
    try {
      const lista = (listaDaTela() || []).filter(ehMaritimo);
      if (!lista.length) { if (!silencioso) tela('<p class="er">Nenhum processo marítimo (MI) nesta lista.</p>'); return; }
      const procs = [], erros = [];
      for (let i = 0; i < lista.length; i++) {
        const it = lista[i]; prog(`Lendo ${it.codigo} (${i + 1}/${lista.length})…`);
        const emp = (it.empresa && it.empresa.id) || GM_getValue('sig_emp') || 106827; GM_setValue('sig_emp', emp);
        try { procs.push(await lerProcesso(emp, it.id)); } catch (e) { erros.push(it.codigo); }
        await sleep(350);
      }
      ultimo = await sincronizar(procs, prog); ultimo.erros = erros;
      if (!silencioso || chip.aberto()) tela();
    } catch (e) { tratarErro(e); }
  }
  async function rodarTudo(silencioso, forcarCompleta) {
    const trava = GM_getValue('radar_trava') || 0;
    if (Date.now() - trava < 15 * 60000) { if (!silencioso) tela('<p class="nt">Já tem uma sincronização em andamento (outra aba). Aguarde.</p>'); return; }
    GM_setValue('radar_trava', Date.now());
    const inicio = Date.now();
    try {
      const emp = GM_getValue('sig_emp') || 106827;
      const ultFull = GM_getValue('radar_ultima_full') || 0, ultInc = GM_getValue('radar_ultima_inc') || 0;
      const completa = forcarCompleta || !ultFull || !ultInc || inicio - ultFull > COMPLETA_A_CADA_H * 3600000;
      const itens = (await listarSigraweb(emp, completa ? 0 : ultInc - 10 * 60000, prog)).filter(ehMaritimo);
      const pend = itens.filter(it => !finalizado(it));
      let reg = itens.filter(finalizado);
      if (reg.length) {   // só os que ainda estão ativos no Radar
        prog('Conferindo processos registrados…');
        if (completa) { const ativos = await idsAtivosNoRadar(); reg = reg.filter(it => ativos.has(norm(it.codigo))); }
        else { const ex = await lerDocs(reg.map(it => nome('ra_processos', norm(it.codigo)))); reg = reg.filter(it => { const d = ex[nome('ra_processos', norm(it.codigo))]; return d && !d.encerrado; }); }
      }
      const procs = [], erros = [];
      for (let i = 0; i < pend.length; i++) {
        const it = pend[i]; prog(`Lendo ${it.codigo} (${i + 1}/${pend.length})…`);
        try { procs.push(await lerProcesso(emp, it.id)); } catch (e) { erros.push(it.codigo); }
        await sleep(300);
      }
      if (!procs.length && !reg.length) {
        GM_setValue('radar_ultima_inc', inicio); if (completa) GM_setValue('radar_ultima_full', inicio); GM_setValue('radar_ultima', inicio);
        ultimo = { lidos: 0, novos: [], ceTrazidas: [], ceFaltaSigraweb: [], alertas: [], saiu: [], erros };
      } else {
        ultimo = await sincronizar(procs, prog, reg); ultimo.erros = erros;
        GM_setValue('radar_ultima_inc', inicio); if (completa) GM_setValue('radar_ultima_full', inicio);
      }
      if (GM_getValue('radar_gravar_eta', true)) {
        try { const l = await etaParaGravar(); if (l.length || (l.subs && l.subs.length)) ultimo.etas = await gravarEtas(l, prog); } catch (e) { console.warn('[Radar Navio/CE] ETA → Sigraweb', e); }
      }
      if (!CE_NO_SIGRAWEB_DESATIVADO && GM_getValue('radar_gravar_ce', false)) {
        try { const l = await ceParaGravar(); if (l.length) ultimo.ces = await gravarCes(l.slice(0, 20), prog); } catch (e) { console.warn('[Radar Navio/CE] CE → Sigraweb', e); }
      }
      if (!silencioso || chip.aberto()) tela();
    } catch (e) { if (!silencioso) tratarErro(e); else console.warn('[Radar Navio/CE]', e); }
    finally { GM_setValue('radar_trava', 0); }
  }
  async function rodarProcesso(id) {
    try {
      prog('Lendo o processo…');
      const atual = ng().get('ProcessoService').getProcesso();
      const emp = (atual && atual.empresa && atual.empresa.id) || GM_getValue('sig_emp') || 106827;
      const p = atual && String(atual.id) === String(id) ? atual : await lerProcesso(emp, id);
      if (!ehMaritimo(p)) { tela('<p class="er">Este processo não é marítimo.</p>'); return; }
      ultimo = await sincronizar([p], prog); ultimo.erros = []; tela();
    } catch (e) { tratarErro(e); }
  }
  function tratarErro(e) {
    if (e && e.message === 'LOGIN') { tela('Faça login no Radar de novo.'); return; }
    const s = e && e.status;
    tela(`<p class="er">Erro ${esc(s || '')}: ${s === 403 ? 'seu usuário não tem permissão de edição no Radar (peça ao administrador).' : 'não consegui sincronizar. Tente de novo.'}</p>`);
  }
  // Radar -> Sigraweb: coloca a CE no campo da aba Transporte e carga (o usuário confere e salva)
  function preencherCe(ce) {
    const inp = W.document.querySelector('[ng-model="processo.ceMercante"],[data-ng-model="processo.ceMercante"]');
    if (!inp) { alertaTela('Abra a aba "Transporte e carga" do processo e clique de novo.'); return; }
    if (inp.disabled || inp.readOnly) { alertaTela('O processo está bloqueado para edição. Libere a edição na aba Registro e tente de novo.'); return; }
    const s = W.angular.element(inp).scope();
    s.$apply(() => { s.processo.ceMercante = ce; });
    inp.style.outline = '3px solid #d97706'; inp.scrollIntoView({ block: 'center' });
    alertaTela('CE colocada no campo. Confira e clique em Salvar no Sigraweb.');
  }
  function alertaTela(t) { const r = pn.querySelector('#rnce-res'); if (r) r.insertAdjacentHTML('afterbegin', `<p class="nt"><b>${esc(t)}</b></p>`); }

  // sincronização automática enquanto a lista estiver aberta
  setInterval(() => {
    if (!GM_getValue('radar_auto', false) || !GM_getValue('radar_refresh')) return;
    if (Date.now() - (GM_getValue('radar_ultima') || 0) < INTERVALO_AUTO_MIN * 60000) return;
    if (ng()) rodarTudo(true);
  }, 60000);
})();
