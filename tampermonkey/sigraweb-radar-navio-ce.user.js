// ==UserScript==
// @name         Sigraweb ⇄ Radar Navio/CE Mercante
// @namespace    https://jefflino7.github.io/radar-navio-ce/
// @version      1.2.0
// @description  Lê os processos marítimos do Sigraweb (navio, CE, BL, previsão, chegada…) e atualiza o Radar Navio/CE Mercante. A CE vai e volta entre os dois sistemas.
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
  const FB_KEY = 'AIzaSyBkOlsDWwD-9267DPRgv7j8uEuub41hAgk';
  const FB_PROJ = 'aduana-sistemas';
  const FS = `https://firestore.googleapis.com/v1/projects/${FB_PROJ}/databases/(default)/documents`;
  const RADAR_URL = 'https://jefflino7.github.io/radar-navio-ce/';
  const INTERVALO_AUTO_MIN = 30;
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
  async function lerProcesso(empId, id) {
    const http = ng().get('$http');
    const r = await http.get(W.options.api.base_url + `/empresa/${empId}/importacao/${id}`);
    return r.data;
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
      rel.alertas.push({ chave: `ce-${cod}-${ceSg}`, a: { tipo: 'ce', titulo: 'CE Mercante localizada', processo: cod, navio, detalhe: `CE ${ceSg} preenchida no Sigraweb`, gravidade: 'ok' } });
      rel.hist.push({ acao: 'CE Mercante localizada (Sigraweb → Radar)', processo: cod, detalhe: ceSg });
    } else if (ceRa && !ceSg) {
      d.cePendenteSigraweb = true;
      rel.ceFaltaSigraweb.push({ cod, ce: ceRa, id: p.id });
    } else if (ceRa && ceSg && ceRa !== ceSg) {
      rel.alertas.push({ chave: `cediv-${cod}-${ceSg}-${ceRa}`, a: { tipo: 'pendencia', titulo: 'CE diferente entre Sigraweb e Radar', processo: cod, navio, detalhe: `Sigraweb ${ceSg} × Radar ${ceRa}. Confira e corrija um dos dois.`, gravidade: 'erro' } });
    } else if (ceRa && ceSg) d.cePendenteSigraweb = false;
    if (!ex) { rel.novos.push(cod); rel.hist.push({ acao: 'processo trazido do Sigraweb', processo: cod, detalhe: navio || '' }); }
    writes.push(wUpd('ra_processos', id, d));
  }

  async function sincronizar(processos, aoAvancar) {
    const agora = Date.now();
    const rel = { lidos: 0, novos: [], ceTrazidas: [], ceFaltaSigraweb: [], alertas: [], hist: [], erros: [] };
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
    const quem = 'Script Sigraweb (' + (GM_getValue('radar_email') || '') + ')';
    rel.hist.forEach(h => writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', ...h, em: agora })));
    writes.push(wNovo('ra_historico', idAuto(), { quem, tipoAutor: 'robo', acao: 'sincronizou com o Sigraweb', processo: '', detalhe: `${rel.lidos} processos · ${rel.novos.length} novos · ${rel.ceTrazidas.length} CE trazidas`, em: agora }));
    aoAvancar && aoAvancar('Gravando no Radar…');
    await gravar(writes);
    GM_setValue('radar_ultima', agora);
    return rel;
  }

  // ---------- interface ----------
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
  box.innerHTML = `<div class="pn" id="rnce-pn"></div><button class="bt" id="rnce-bt" title="Sincronizar com o Radar Navio/CE Mercante">⇄ Radar Navio/CE</button>`;
  document.body.appendChild(box);
  const pn = box.querySelector('#rnce-pn');
  box.querySelector('#rnce-bt').onclick = () => { box.classList.toggle('open'); tela(); };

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
    const naLista = !!listaDaTela();
    const m = location.hash.match(/#\/importacao\/(\d+)/);
    const auto = GM_getValue('radar_auto', false);
    pn.innerHTML = `<h3>Radar Navio/CE Mercante</h3><p class="nt">Conectado como ${esc(GM_getValue('radar_email') || '')} · última sincronização ${fmt(GM_getValue('radar_ultima'))}</p>
      ${naLista ? '<button class="b" id="rnce-sl">Sincronizar processos marítimos desta lista</button>' : ''}
      ${m ? '<button class="b" id="rnce-sp">Sincronizar este processo</button>' : ''}
      ${!naLista && !m ? '<p class="nt">Abra Importação › Processos (lista) ou um processo marítimo para sincronizar.</p>' : ''}
      <label class="ck"><input type="checkbox" id="rnce-auto" ${auto ? 'checked' : ''}> Sincronizar sozinho a cada ${INTERVALO_AUTO_MIN} min enquanto a lista estiver aberta</label>
      <div id="rnce-res">${msg || (ultimo ? resumo(ultimo) : '')}</div>
      <p class="nt"><a href="${RADAR_URL}" target="_blank" rel="noopener">Abrir o Radar</a> · <a href="#" id="rnce-sair">Sair do Radar</a></p>`;
    pn.querySelector('#rnce-auto').onchange = e => GM_setValue('radar_auto', e.target.checked);
    pn.querySelector('#rnce-sair').onclick = e => { e.preventDefault(); GM_deleteValue('radar_refresh'); idToken = null; tela(); };
    if (naLista) pn.querySelector('#rnce-sl').onclick = () => rodarLista();
    if (m) pn.querySelector('#rnce-sp').onclick = () => rodarProcesso(m[1]);
    pn.querySelectorAll('[data-cecopy]').forEach(b => b.onclick = () => navigator.clipboard.writeText(b.dataset.cecopy));
    pn.querySelectorAll('[data-cefill]').forEach(b => b.onclick = () => preencherCe(b.dataset.cefill));
  }
  function resumo(r) {
    const falta = r.ceFaltaSigraweb.map(x => `<li>${esc(x.cod)} — CE <b>${esc(x.ce)}</b> <button class="b b2" data-cecopy="${esc(x.ce)}">Copiar</button>${location.hash.includes('/' + x.id) ? ` <button class="b" data-cefill="${esc(x.ce)}">Pôr no campo CE</button>` : ` <a href="#/importacao/${esc(x.id)}">abrir</a>`}</li>`).join('');
    return `<p class="ok">✓ ${r.lidos} processos sincronizados · ${r.novos.length} novos no Radar · ${r.ceTrazidas.length} CE trazidas do Sigraweb · ${r.alertas.length} avisos</p>
      ${falta ? `<p><b>CE que estão no Radar e faltam no Sigraweb:</b></p><ul>${falta}</ul><p class="nt">O Robô Sigraweb grava sozinho quando a api-key estiver ligada. Até lá, use "Pôr no campo CE" na aba Transporte e carga e salve.</p>` : ''}
      ${r.erros.length ? `<p class="er">Falharam: ${esc(r.erros.join(', '))}</p>` : ''}`;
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
      if (!silencioso || box.classList.contains('open')) tela();
    } catch (e) { tratarErro(e); }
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
    if (listaDaTela()) rodarLista(true);
  }, 60000);
})();
