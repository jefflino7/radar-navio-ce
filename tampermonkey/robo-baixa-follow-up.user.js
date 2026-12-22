// ==UserScript==
// @name         Robô Baixa Follow-Up (Sigraweb)
// @namespace    aduana.jeferson
// @version      1.5.1
// @description  Aba "Previsão de Chegada" do Follow-Up Operacional: baixa dos Encerrados (carga entregue / aguardando entrega após atualizar a Situação), Ag. Embarque → Ag. Chegada lendo a data do BL, e todos os modais da aba Ag. Liberação Carregamento: Pré-registro completo e, na carga entregue, Desembaraço + Solicitação de Fechamento com a data da situação no Portal Único.
// @match        https://app.sigraweb.com/*
// @grant        none
// @downloadURL  https://jefflino7.github.io/radar-navio-ce/tampermonkey/robo-baixa-follow-up.user.js
// @updateURL    https://jefflino7.github.io/radar-navio-ce/tampermonkey/robo-baixa-follow-up.user.js
// @run-at       document-idle
// ==/UserScript==

/*
 * REGRAS (validadas no piloto de 03/12/2026):
 * - Só processa Status "Encerrados" com Status da DUIMP:
 *   a) "Desembaracada Carga Entregue" / "Desembaraçada, carga entregue" -> baixa direta;
 *   b) "Desembaracada Aguardando Entrega Carga" / "Desembaraçada, aguardando entrega de carga" ->
 *      primeiro atualiza a Situação (Follow-up > Situação > Atualizar, consulta no Portal Único).
 *      Se voltar "carga entregue", dá baixa; se continuar aguardando, PULA (tenta de novo na próxima triagem).
 * - (v1.1, 04/12/2026) A atualização da Situação é feita ANTES de mexer em datas.
 * - (v1.2, 06/12/2026) Status "Ag. Embarque" com Status da DUIMP vazio: lê o PDF do CONHECIMENTO DE EMBARQUE
 *   (menu Documentos), pega a data "Shipped/Laden/Stowed on board" (ou a data de emissão, ou a única data do BL)
 *   e preenche SÓ "Previsão de Embarque" e "Embarque" (os que estiverem vazios) + hora do momento.
 *   O processo passa para "Ag. Chegada". Pula se: sem BL, BL escaneado (sem texto), BL sem data (rascunho),
 *   BL com datas diferentes sem rótulo, ou data incoerente (futura, muito antiga ou depois da Previsão de Chegada).
 * - Campos do Pré-registro conferidos, nesta ordem:
 *   Previsão de Embarque, Embarque, Previsão de Chegada, Chegada no Brasil,
 *   Chegada no Local de Despacho, Presença de Carga.
 * - Campo vazio recebe a DATA do campo preenchido mais próximo nessa sequência
 *   (empate: o anterior) e a HORA do momento do preenchimento.
 * - Nunca altera campo já preenchido. Marinha Mercante não é tocada.
 * - Não digita no calendário (ele corrompe o mês): grava a data direto no processo.
 * - Após salvar, recarrega o processo e confere no servidor se os 6 campos ficaram preenchidos.
 */

(function () {
  'use strict';

  const EMPRESA = '106827';
  const API_LISTA = `https://api.sigraweb.com/empresa/${EMPRESA}/painel-controle/widget-dados`;
  const URL_FOLLOWUP = '#/sigra-insights/65';
  const CAMPOS = ['dtPrevisaoEmbarque', 'dtEmbarque', 'dtPrevisaoChegada', 'dtChegadaBrasil', 'dtChegadaLocalDespacho', 'dtPresencaCarga'];
  const NOMES = {
    dtPrevisaoEmbarque: 'Previsão de Embarque', dtEmbarque: 'Embarque', dtPrevisaoChegada: 'Previsão de Chegada',
    dtChegadaBrasil: 'Chegada no Brasil', dtChegadaLocalDespacho: 'Chegada no Local de Despacho', dtPresencaCarga: 'Presença de Carga',
    dtEntregaTransportador: 'Entrega', dtLiberacaoCarregamento: 'Liberação para Carregamento', dtSaidaRecinto: 'Saída Recinto', dtChegadaCliente: 'Chegada Importador',
    dtSolicitacaoFechamento: 'Solicitação de Fechamento'
  };
  // bloco "Desembaraço" do Follow-up + "Solicitação de Fechamento" (aba Conclusão), com a data em que o Portal Único
  // informou "Desembaraçada, carga entregue" (Follow-up > Situação). Aéreo sem essa situação: data de entrega do CCT Aéreo.
  const CAMPOS_DES = ['dtEntregaTransportador', 'dtLiberacaoCarregamento', 'dtSaidaRecinto', 'dtChegadaCliente', 'dtSolicitacaoFechamento'];
  const TODOS = CAMPOS.concat(CAMPOS_DES);
  // "Desembaraçada, carga entregue" em qualquer etapa (menos Encerrados): pega quem ainda tem campo do Desembaraço
  // ou a Solicitação de Fechamento vazia (ex.: processos parados em Ag. Saída Recinto ou Consultas)
  const CONSULTA_ENTREGUE = {
    tipo: 'tabela',
    consulta: {
      tabela: 'imp_processo',
      colunas: ['-public-id.-public-processo.id.codigo', '-public-id.-public-processo.id.id_parceiro.-public-sis_empresa.id.nome', '@status', 'status',
        '-public-id_modal.-global-sx_modal.id.nome', 'dt_entrega_transportador', 'dt_liberacao_carregamento', 'dt_saida_recinto', 'dt_chegada_cliente',
        '-public-id.-public-processo.id.dt_solicitacao_fechamento'],
      filtros: [{ coluna: 'status', op: '=', valor: 'Desembaraçada, carga entregue' }, { coluna: '@status', op: '!=', valor: 'Encerrados' }],
      limite: 200
    },
    filtros_painel: [], pagina: 0
  };
  // Todos os modais da aba "Ag. Liberação Carregamento" (lista de Processos do Sigraweb)
  const CONSULTA_AGLIB = {
    tipo: 'tabela',
    consulta: {
      tabela: 'imp_processo',
      colunas: ['-public-id.-public-processo.id.codigo', '-public-id.-public-processo.id.id_parceiro.-public-sis_empresa.id.nome', '@status', 'status', '-public-id_modal.-global-sx_modal.id.nome'],
      filtros: [{ coluna: '@status', op: '=', valor: 'Ag. Liberação Carregamento' }],
      limite: 200
    },
    filtros_painel: [], pagina: 0
  };
  const KEY = 'roboBaixaFollowUp_v1';
  const MAX_ERROS_SEGUIDOS = 3;

  // Mesma consulta da aba "Previsão de Chegada"
  const CONSULTA = {
    tipo: 'tabela',
    consulta: {
      tabela: 'imp_processo',
      colunas: ['-public-id.-public-processo.id.codigo', '-public-id.-public-processo.id.id_parceiro.-public-sis_empresa.id.nome',
        '-public-id.-public-processo.id.codigo_cliente', '@exportadores', 'doc_carga', 'nome_veiculo', 'dt_previsao_chegada',
        'dt_chegada_brasil', '-public-id_pais_procedencia.-global-sx_pais.id.nome',
        '-public-id_transportador.-public-op_transportador_nacional.id.nome', 'observacao',
        '-public-id.-public-processo.id.ultima_pendencia', '@status', 'status'],
      filtros: [{ coluna: 'dt_previsao_chegada', op: 'PREENCHIDO' }, { coluna: 'dt_chegada_local_despacho', op: 'NÃO PREENCHIDO' }],
      ordenacao_coluna: 'dt_previsao_chegada', ordenacao_direcao: 'ASC', limite: 200
    },
    filtros_painel: [], pagina: 1
  };

  // ---------- utilidades ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const ng = () => window.angular;
  const $http = () => ng().element(document.body).injector().get('$http');
  const fmt = v => (v ? window.moment(v).format('DD/MM/YYYY HH:mm') : '');
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch (e) { return null; } };
  const save = s => localStorage.setItem(KEY, JSON.stringify(s));
  const novoEstado = () => ({ fila: [], feitos: [], rodando: false, limite: 0, criado: new Date().toISOString(), auto: false, horarios: '07:30,12:30,16:30', rodadasAuto: {} });
  let estado = load() || novoEstado();
  // fila montada por outra versão do robô é descartada (ela pode não ter os processos das regras novas)
  const VERSAO = '1.5';
  if (estado.versao !== VERSAO) { estado.fila = []; estado.triadoEm = null; estado.versao = VERSAO; save(estado); }

  // 'entregue'   = Encerrados + Desembaraçada, carga entregue  -> baixa direta
  // 'aguardando' = Encerrados + Desembaraçada, aguardando entrega -> atualiza a Situação no Portal Único antes
  function tipoProcesso(r) {
    if (r['@status'] !== 'Encerrados') return null;
    const s = String(r.status || '').toLowerCase();
    if (!s.includes('desembara')) return null;
    if (s.includes('entregue') && !s.includes('aguardando')) return 'entregue';
    if (s.includes('aguardando entrega')) return 'aguardando';
    return null;
  }
  // 'embarque' = Ag. Embarque + Status da DUIMP vazio -> data do BL em Previsão de Embarque / Embarque
  function tipoProcessoTodos(r) {
    if (r['@status'] === 'Ag. Embarque' && !String(r.status || '').replace(/-/g, '').trim()) return 'embarque';
    return tipoProcesso(r);
  }
  const statusEntregue = s => { s = (s || '').toLowerCase(); return s.includes('desembara') && s.includes('entregue') && !s.includes('aguardando'); };

  // ---------- TRIADOR ----------
  async function triar() {
    log('🔎 Triador: lendo a aba Previsão de Chegada...');
    const todos = [];
    for (let pg = 1; pg < 50; pg++) {
      const body = JSON.parse(JSON.stringify(CONSULTA)); body.pagina = pg;
      const d = (await $http().post(API_LISTA, body)).data;
      todos.push(...(d.registros || []));
      if (!d.registros || d.registros.length < 200) break;
    }
    // Ag. Liberação Carregamento (todos os modais): Desembaraçada aguardando entrega / aguardando pendência / carga entregue
    let aereos = [];
    try {
      const d = (await $http().post(API_LISTA, CONSULTA_AGLIB)).data;
      aereos = (d.registros || []).filter(r => /desembara/i.test(r.status || ''));
    } catch (e) { log('⚠️ Não consegui ler a aba Ag. Liberação Carregamento: ' + e.message); }
    try {
      for (let pg = 0; pg < 15; pg++) {
        const body = JSON.parse(JSON.stringify(CONSULTA_ENTREGUE)); body.pagina = pg;
        const d = (await $http().post(API_LISTA, body)).data;
        const L = d.registros || [];
        L.filter(r => !r.dt_entrega_transportador || !r.dt_liberacao_carregamento || !r.dt_saida_recinto || !r.dt_chegada_cliente ||
          !r['-public-id.-public-processo.id.dt_solicitacao_fechamento']).forEach(r => { if (!aereos.some(a => a.id === r.id)) aereos.push(r); });
        if (!L.length || pg + 1 >= (d.total_paginas || 1)) break;
      }
    } catch (e) { log('⚠️ Não consegui ler os processos com carga entregue: ' + e.message); }
    const idsPc = new Set(todos.map(r => r.id));
    aereos.filter(r => !idsPc.has(r.id)).forEach(r => todos.push(Object.assign({ __aereo: true }, r)));
    // o "já feito" só vale para os tipos antigos: na Ag. Liberação Carregamento o status muda com o tempo
    // (aguardando entrega -> carga entregue), então o robô sempre olha de novo
    const jaFeitos = new Set(estado.feitos.filter(f => f.resultado === 'OK' && f.tipo !== 'aereo').map(f => f.id));
    // primeiro os "carga entregue" (rápidos), depois os "aguardando entrega" (consulta no Portal Único)
    const ordem = { entregue: 0, aereo: 1, embarque: 2, aguardando: 3 };
    const tipoDe = r => (r.__aereo ? 'aereo' : tipoProcessoTodos(r));
    const fila = todos.filter(r => tipoDe(r) && !jaFeitos.has(r.id)).map(r => ({
      id: r.id,
      codigo: r['-public-id.-public-processo.id.codigo'],
      importador: r['-public-id.-public-processo.id.id_parceiro.-public-sis_empresa.id.nome'],
      statusDuimp: r.status,
      tipo: tipoDe(r),
      modal: r['-public-id_modal.-global-sx_modal.id.nome'] || ''
    })).sort((a, b) => ordem[a.tipo] - ordem[b.tipo]);
    estado.fila = fila; estado.triadoEm = Date.now(); save(estado);
    const n = t => fila.filter(f => f.tipo === t).length;
    log(`🔎 Triador: ${n('entregue')} carga entregue + ${n('aguardando')} aguardando entrega + ${n('embarque')} Ag. Embarque (data do BL) na Previsão de Chegada, e ${n('aereo')} em Ag. Liberação Carregamento ou com carga entregue sem baixa (todos os modais).`);
    render();
    return fila;
  }

  // ---------- abrir processo ----------
  async function abrirProcesso(id) {
    location.hash = `#/importacao/${id}?r=${Date.now()}`;
    for (let t = 0; t < 60; t++) {
      await sleep(500);
      const el = document.querySelector('input[ng-model="processo.dtEmbarque"]');
      const sc = el && ng().element(el).scope();
      if (sc && sc.processo && String(sc.processo.id) === String(id)) {
        await sleep(1200); // deixa o Angular terminar de montar
        const el2 = document.querySelector('input[ng-model="processo.dtEmbarque"]');
        return ng().element(el2).scope();
      }
    }
    throw new Error('processo não carregou');
  }

  // ---------- ATUALIZADOR DE SITUAÇÃO (Portal Único) ----------
  // Igual a clicar em Follow-up > aba Situação > Atualizar. Feito ANTES de mexer em qualquer data,
  // senão a consulta falha ("Cannot construct Date from String ...").
  async function atualizarSituacao(item) {
    const sc0 = await abrirProcesso(item.id);
    const antes = sc0.processo.status;
    if (!(sc0.processo.cdDi || sc0.processo.cdDuimp)) return { ok: false, antes, depois: antes, motivo: 'processo sem DI/DUIMP para consultar' };
    const botao = () => document.querySelector('#tab-situacao a[ng-click="atualizarSituacao()"]');
    if (!botao()) throw new Error('botão Atualizar da aba Situação não encontrado');
    const sc = ng().element(botao()).scope();
    log(`🔄 ${item.codigo}: consultando a situação no Portal Único (pode levar 1–3 min)...`);
    sc.$apply(() => sc.atualizarSituacao());
    const t0 = Date.now();
    await sleep(3000);
    while (Date.now() - t0 < 240000) { // até 4 min
      const b = botao(); const s = b && ng().element(b).scope();
      if (!s || !s.atualizandoSituacao) break;
      await sleep(3000);
    }
    await sleep(2000);
    // relê o processo do servidor; se a consulta ainda estiver rodando lá, tenta de novo depois de 1 min
    let depois = '';
    for (let tent = 0; tent < 3; tent++) {
      const sc2 = await abrirProcesso(item.id);
      depois = sc2.processo.status;
      if (statusEntregue(depois)) return { ok: true, antes, depois };
      if (tent < 2) await sleep(60000);
    }
    return { ok: false, antes, depois, motivo: `Portal Único ainda informa: ${depois}` };
  }

  // ---------- LEITOR DE BL (PDF) — sem bibliotecas externas ----------
  // Extrai o texto (com posição) de PDFs gerados por sistema e procura a data de embarque.
  // PDFs escaneados (só imagem) não têm texto: o robô pula e avisa.
  async function inflar(u8) {
    const ds = new DecompressionStream('deflate');
    const w = ds.writable.getWriter();
    w.write(u8).catch(() => { }); w.close().catch(() => { });
    const r = ds.readable.getReader(); const parts = []; let tot = 0;
    while (true) {
      let res; try { res = await r.read(); } catch (e) { break; }
      if (res.done) break; parts.push(res.value); tot += res.value.length;
    }
    const out = new Uint8Array(tot); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const latin1 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };

  async function textoDoPdf(u8) {
    const bin = latin1(u8);
    const objs = {};
    const reObj = /(\d+)\s+0\s+obj\b/g; let m;
    while ((m = reObj.exec(bin))) {
      const id = m[1]; const ini = m.index + m[0].length; const fim = bin.indexOf('endobj', ini);
      if (fim < 0) break;
      const corpo = bin.slice(ini, fim); const sIdx = corpo.search(/stream\r?\n/);
      const o = { dict: sIdx >= 0 ? corpo.slice(0, sIdx) : corpo };
      if (sIdx >= 0) {
        const nl = corpo.slice(sIdx).match(/stream\r?\n/)[0].length;
        const sIni = ini + sIdx + nl; let sFim = bin.indexOf('endstream', sIni);
        const len = o.dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/); if (len) sFim = sIni + parseInt(len[1], 10);
        o.raw = u8.subarray(sIni, sFim);
      }
      objs[id] = o; reObj.lastIndex = fim;
    }
    const conteudo = async o => { if (!o || !o.raw) return ''; if (/FlateDecode/.test(o.dict)) return latin1(await inflar(o.raw)); return latin1(o.raw); };

    // fontes: nome (/F1) -> {doisBytes, mapa}
    const nomesFonte = {};
    for (const id in objs) {
      const d = objs[id].dict; const fm = d.match(/\/Font\s*<<([^>]*)>>/);
      const blocos = fm ? [fm[1]] : [];
      const fr = d.match(/\/Font\s+(\d+)\s+0\s+R/); if (fr && objs[fr[1]]) blocos.push(objs[fr[1]].dict);
      for (const b of blocos) for (const x of b.matchAll(/\/([\w.+-]+)\s+(\d+)\s+0\s+R/g)) nomesFonte[x[1]] = x[2];
    }
    const fontes = {};
    for (const [nome, ref] of Object.entries(nomesFonte)) {
      const fo = objs[ref]; if (!fo) continue;
      const f = { doisBytes: /\/Subtype\s*\/Type0/.test(fo.dict), mapa: {} };
      const tu = fo.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
      if (tu && objs[tu[1]]) {
        const cm = await conteudo(objs[tu[1]]);
        const hex2s = h => { let s = ''; for (let i = 0; i < h.length; i += 4) s += String.fromCharCode(parseInt(h.substr(i, 4), 16)); return s; };
        for (const bl of cm.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
          for (const x of bl[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) f.mapa[parseInt(x[1], 16)] = hex2s(x[2]);
        for (const bl of cm.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
          for (const x of bl[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
            const a = parseInt(x[1], 16), b = parseInt(x[2], 16);
            if (x[4]) { const base = parseInt(x[4], 16); for (let c = a; c <= b; c++) f.mapa[c] = String.fromCharCode(base + c - a); }
            else { const arr = [...x[5].matchAll(/<([0-9A-Fa-f]+)>/g)]; for (let c = a; c <= b && c - a < arr.length; c++) f.mapa[c] = hex2s(arr[c - a][1]); }
          }
      }
      fontes[nome] = f;
    }

    // conteúdo das páginas
    const itens = []; let pagina = 0;
    const idsConteudo = [];
    for (const id in objs) {
      const d = objs[id].dict; if (!/\/Type\s*\/Page\b/.test(d)) continue;
      const c = d.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/); if (!c) continue;
      idsConteudo.push([...c[1].matchAll(/(\d+)\s+0\s+R/g)].map(x => x[1]));
    }
    for (const ids of idsConteudo) {
      pagina++;
      let s = ''; for (const id of ids) s += (await conteudo(objs[id])) + '\n';
      let fonte = null, x = 0, y = 0, lx = 0, ly = 0, lead = 0, i = 0; const pilha = [];
      const decod = bytes => {
        const f = fonte || { doisBytes: false, mapa: {} }; let t = '';
        if (f.doisBytes) { for (let k = 0; k + 1 < bytes.length; k += 2) { const c = (bytes[k] << 8) | bytes[k + 1]; t += f.mapa[c] ?? ''; } }
        else for (const c of bytes) t += f.mapa[c] ?? String.fromCharCode(c);
        return t;
      };
      const lerLiteral = () => { // s[i] === '('
        const b = []; let prof = 1; i++;
        while (i < s.length && prof > 0) {
          let ch = s[i];
          if (ch === '\\') {
            const n = s[i + 1]; i += 2;
            if (/[0-7]/.test(n)) { let o = n; while (o.length < 3 && /[0-7]/.test(s[i])) o += s[i++]; b.push(parseInt(o, 8) & 255); continue; }
            const esc = { n: 10, r: 13, t: 9, b: 8, f: 12 }; if (n in esc) b.push(esc[n]); else if (n === '\r' || n === '\n') { } else b.push(n.charCodeAt(0));
            continue;
          }
          if (ch === '(') prof++; else if (ch === ')') { prof--; if (!prof) { i++; break; } }
          b.push(ch.charCodeAt(0) & 255); i++;
        }
        return b;
      };
      const lerHex = () => { const f = s.indexOf('>', i); const h = s.slice(i + 1, f).replace(/\s/g, ''); i = f + 1; const b = []; for (let k = 0; k < h.length; k += 2) b.push(parseInt((h.substr(k, 2) + '0').slice(0, 2), 16)); return b; };
      const emitir = t => { if (t && t.trim()) itens.push({ t, x, y, p: pagina }); };
      while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '%') { while (i < s.length && s[i] !== '\n') i++; continue; }
        if (ch === '(') { pilha.push({ str: lerLiteral() }); continue; }
        if (ch === '<' && s[i + 1] !== '<') { pilha.push({ str: lerHex() }); continue; }
        if (ch === '[') { // array do TJ
          i++; const arr = [];
          while (i < s.length && s[i] !== ']') {
            if (s[i] === '(') arr.push(lerLiteral()); else if (s[i] === '<') arr.push(lerHex()); else i++;
          }
          i++; pilha.push({ arr }); continue;
        }
        if (ch === '/') { const mm = s.slice(i).match(/^\/[^\s\/\[\]()<>{}%]+/); pilha.push({ nome: mm[0].slice(1) }); i += mm[0].length; continue; }
        const tok = s.slice(i).match(/^[^\s\/\[\]()<>{}%]+/); if (!tok) { i++; continue; }
        const w = tok[0]; i += w.length;
        if (/^[-+.\d]+$/.test(w)) { pilha.push({ num: parseFloat(w) }); continue; }
        const nums = () => pilha.filter(p => 'num' in p).map(p => p.num);
        switch (w) {
          case 'Tf': { const n = pilha.find(p => p.nome); fonte = n ? fontes[n.nome] || null : null; break; }
          case 'Tm': { const v = nums().slice(-6); x = lx = v[4] || 0; y = ly = v[5] || 0; break; }
          case 'Td': case 'TD': { const v = nums().slice(-2); lx += v[0] || 0; ly += v[1] || 0; x = lx; y = ly; if (w === 'TD') lead = -(v[1] || 0); break; }
          case 'TL': lead = nums().slice(-1)[0] || 0; break;
          case 'T*': ly -= lead; x = lx; y = ly; break;
          case 'BT': x = lx = 0; y = ly = 0; break;
          case 'Tj': case "'": case '"': { const st = pilha.filter(p => p.str).pop(); if (w !== 'Tj') { ly -= lead; x = lx; y = ly; } if (st) emitir(decod(st.str)); break; }
          case 'TJ': { const a = pilha.filter(p => p.arr).pop(); if (a) emitir(a.arr.map(decod).join('')); break; }
        }
        pilha.length = 0;
      }
    }
    return itens;
  }

  const MESES = { JAN: 1, FEB: 2, FEV: 2, MAR: 3, APR: 4, ABR: 4, MAY: 5, MAI: 5, JUN: 6, JUL: 7, AUG: 8, AGO: 8, SEP: 9, SEPT: 9, SET: 9, OCT: 10, OUT: 10, NOV: 11, DEC: 12, DEZ: 12 };
  // devolve [{dia,mes,ano}] encontrados num texto (formatos comuns de BL)
  function acharDatas(t) {
    const r = []; const T = t.toUpperCase();
    const ok = (d, m, a) => { a = a < 100 ? 2000 + a : a; if (d >= 1 && d <= 31 && m >= 1 && m <= 12 && a >= 2020 && a <= 2035) r.push({ dia: d, mes: m, ano: a }); };
    const mesRe = '(JAN|FEB|FEV|MAR|APR|ABR|MAY|MAI|JUN|JUL|AUG|AGO|SEPT|SEP|SET|OCT|OUT|NOV|DEC|DEZ)[A-Z]*';
    for (const x of T.matchAll(new RegExp(`\\b(\\d{1,2})(?:ST|ND|RD|TH)?[\\s\\-./,]*${mesRe}[\\s\\-./,]*(\\d{4}|\\d{2})\\b`, 'g'))) ok(+x[1], MESES[x[2]], +x[3]);
    for (const x of T.matchAll(new RegExp(`\\b${mesRe}[\\s\\-./,]*(\\d{1,2})(?:ST|ND|RD|TH)?[\\s\\-./,]+(\\d{4})\\b`, 'g'))) ok(+x[2], MESES[x[1]], +x[3]);
    for (const x of T.matchAll(/\b(20\d{2})[-./](\d{1,2})[-./](\d{1,2})\b/g)) ok(+x[3], +x[2], +x[1]);
    for (const x of T.matchAll(/\b(\d{1,2})[-./](\d{1,2})[-./](20\d{2})\b/g)) ok(+x[1], +x[2], +x[3]); // dd/mm/aaaa
    return r;
  }

  // escolhe a data de embarque: 1º "shipped/laden on board", 2º data de emissão do BL
  function dataEmbarqueDoBl(itens) {
    // junta itens da mesma linha (mesma página e y parecido) para pegar datas quebradas em pedaços
    const linhas = [];
    const ord = [...itens].sort((a, b) => a.p - b.p || b.y - a.y || a.x - b.x);
    for (const it of ord) {
      // mesma linha: mesmo y e x dentro do trecho já montado (alguns PDFs repetem o x de cada pedaço)
      const l = linhas.find(l => l.p === it.p && Math.abs(l.y - it.y) < 2.5 && it.x >= l.x - 2 && it.x - l.xf < 40);
      if (l) { l.t += ' ' + it.t; l.xf = Math.max(l.xf, it.x + it.t.length * 4); } else linhas.push({ t: it.t, x: it.x, y: it.y, p: it.p, xf: it.x + it.t.length * 4 });
    }
    const cands = [];
    for (const l of linhas) {
      const vistos = new Set();
      // procura no texto normal e no texto sem espaços (PDFs que separam cada letra: "2 0 2 6 - 1 1 - 1 7")
      for (const d of [...acharDatas(l.t), ...acharDatas(l.t.replace(/\s+/g, ''))]) {
        const k = `${d.dia}/${d.mes}/${d.ano}`; if (vistos.has(k)) continue; vistos.add(k);
        cands.push({ ...d, x: l.x, y: l.y, p: l.p, t: l.t });
      }
    }
    if (!cands.length) return null;
    const rotulos = [
      { tipo: 'a bordo', re: /(SHIPPED|LADEN|LOADED|STOWED)\s*ON\s*BOARD|ON\s*BOARD\s*DATE|DATE\s*(OF\s*)?SHIPMENT|SHIPMENT\s*DATE|DATA\s*DE\s*EMBARQUE/i },
      { tipo: 'emissão', re: /DATED\s*ON|DATE\s*OF\s*ISSUE|PLACE\s*(AND|&)\s*DATE\s*OF\s*ISSUE|ISSUE\s*DATE|DATA\s*DE\s*EMISS/i }
    ];
    for (const rot of rotulos) {
      const labs = linhas.filter(l => rot.re.test(l.t) || rot.re.test(l.t.replace(/\s+/g, '')));
      let melhor = null;
      for (const lb of labs) for (const c of cands) {
        if (c.p !== lb.p) continue;
        const dy = lb.y - c.y, dx = c.x - lb.x; // data na mesma linha à direita ou logo abaixo
        if (dy < -3 || dy > 45 || dx < -60 || dx > 260) continue;
        const dist = Math.abs(dy) * 2 + Math.abs(dx) * 0.5 + (c.t === lb.t ? -50 : 0);
        if (!melhor || dist < melhor.dist) melhor = { ...c, dist, tipo: rot.tipo };
      }
      if (melhor) return melhor;
    }
    // sem rótulo em texto (rótulos fazem parte da imagem do formulário): só aceita se todas as datas do BL forem iguais
    const distintas = [...new Set(cands.map(c => `${c.dia}/${c.mes}/${c.ano}`))];
    if (distintas.length === 1) return { ...cands[0], tipo: 'única data do BL' };
    return { ambiguo: true, datas: distintas };
  }

  // ---------- AG. EMBARQUE: data do BL ----------
  const CAMPOS_EMB = ['dtPrevisaoEmbarque', 'dtEmbarque'];
  const nomeTipoDoc = d => String((d.tipo && (d.tipo.nome || d.tipo.descricao)) || d.tipo || '');
  async function preencherEmbarque(item) {
    const sc = await abrirProcesso(item.id);
    const p = sc.processo;
    const antes = {}; CAMPOS.forEach(k => (antes[k] = fmt(p[k])));
    if (p.dtPrevisaoEmbarque && p.dtEmbarque) return { resultado: 'OK', motivo: 'Previsão de Embarque e Embarque já estavam preenchidos', antes };
    const bls = (p.documentos || []).filter(d => /conhecimento/i.test(nomeTipoDoc(d)))
      .sort((a, b) => String(a.dtCriacao).localeCompare(String(b.dtCriacao)));
    if (!bls.length) return { resultado: 'PULADO', motivo: 'sem CONHECIMENTO DE EMBARQUE em Documentos', antes };
    const bl = bls[bls.length - 1];
    const arq = (await $http().get(`https://api.sigraweb.com/empresa/${EMPRESA}/processo/${item.id}/documento/${bl.id}`)).data;
    const ref = `BL ${bl.numero || ''}`.trim();
    if (!/\.pdf$/i.test(arq.nome || '')) return { resultado: 'PULADO', motivo: `${ref} não é PDF (${arq.nome})`, antes };
    const u8 = Uint8Array.from(atob(arq.conteudoBase64), c => c.charCodeAt(0));
    const itens = await textoDoPdf(u8);
    if (!itens.length) return { resultado: 'PULADO', motivo: `${ref} escaneado (só imagem): preencher manualmente`, antes };
    const r = dataEmbarqueDoBl(itens);
    if (!r) return { resultado: 'PULADO', motivo: `${ref} sem data (pode ser rascunho)`, antes };
    if (r.ambiguo) return { resultado: 'PULADO', motivo: `${ref} tem datas diferentes (${r.datas.join(', ')}): conferir manualmente`, antes };
    const data = window.moment(`${r.dia}/${r.mes}/${r.ano}`, 'D/M/YYYY');
    const dataTxt = data.format('DD/MM/YYYY');
    const hoje = window.moment().endOf('day');
    if (data.isAfter(hoje)) return { resultado: 'PULADO', motivo: `data do ${ref} (${dataTxt}) é futura`, antes };
    if (p.dtCriacao && data.isBefore(window.moment(p.dtCriacao).subtract(180, 'days'))) return { resultado: 'PULADO', motivo: `data do ${ref} (${dataTxt}) muito anterior à criação do processo`, antes };
    if (p.dtPrevisaoChegada && data.isAfter(window.moment(p.dtPrevisaoChegada))) return { resultado: 'PULADO', motivo: `data do ${ref} (${dataTxt}) depois da Previsão de Chegada`, antes };

    // o processo pode ter sido recarregado enquanto o PDF era lido: pega o scope atual
    const sc2 = ng().element(document.querySelector('input[ng-model="processo.dtEmbarque"]')).scope();
    if (!sc2 || String(sc2.processo.id) !== String(item.id)) throw new Error('processo mudou durante a leitura do BL');
    const p2 = sc2.processo;
    const hora = window.moment().format('HH:mm');
    const fills = {};
    CAMPOS_EMB.forEach(k => { if (!p2[k]) fills[k] = `${dataTxt} ${hora}`; });
    Object.entries(fills).forEach(([k, v]) => {
      const dt = window.moment(v, 'DD/MM/YYYY HH:mm').toDate();
      document.querySelectorAll(`input[ng-model="processo.${k}"],input[ng-model="getProcesso().${k}"]`).forEach(el => { try { window.jQuery(el).datepicker('setDate', dt); } catch (e) { } });
    });
    sc2.$apply(() => Object.entries(fills).forEach(([k, v]) => {
      p2[k] = window.moment(v, 'DD/MM/YYYY HH:mm').utc().format('YYYY-MM-DDTHH:mm:ss.SSS[+0000]');
    }));
    await sleep(400);
    const btn = [...document.querySelectorAll('a,button,div,span')]
      .find(e => e.innerText && e.innerText.trim() === 'Salvar' && e.offsetParent && e.children.length < 3);
    if (!btn) throw new Error('botão Salvar não encontrado');
    btn.click();
    await sleep(4500);
    return { resultado: 'SALVO', antes, fills, dataBl: `${dataTxt} (${r.tipo}, ${ref})` };
  }

  // ---------- PREENCHEDOR ----------
  function calcularPreenchimento(p) {
    const vals = CAMPOS.map(k => (p[k] ? window.moment(p[k]) : null));
    const hora = window.moment().format('HH:mm');
    const fills = {};
    for (let i = 0; i < CAMPOS.length; i++) {
      if (vals[i]) continue;
      let ref = null;
      for (let d = 1; d < CAMPOS.length && !ref; d++) {
        for (const j of [i - d, i + d]) { if (j >= 0 && j < CAMPOS.length && vals[j]) { ref = vals[j]; break; } }
      }
      if (!ref) return null; // nenhuma data de referência
      const dia = ref.format('DD/MM/YYYY');
      vals[i] = window.moment(`${dia} ${hora}`, 'DD/MM/YYYY HH:mm');
      fills[CAMPOS[i]] = `${dia} ${hora}`;
    }
    return fills;
  }

  async function preencherESalvar(item) {
    const sc = await abrirProcesso(item.id);
    const p = sc.processo;
    const st = (p.status || '').toLowerCase();
    if (!(st.includes('desembara') && st.includes('entregue')) || st.includes('aguardando')) {
      return { resultado: 'PULADO', motivo: `status no processo: ${p.status}` };
    }
    const antes = {}; CAMPOS.forEach(k => (antes[k] = fmt(p[k])));
    const fills = calcularPreenchimento(p);
    if (fills === null) return { resultado: 'PULADO', motivo: 'nenhuma data de referência no Pré-registro', antes };
    if (!Object.keys(fills).length) return { resultado: 'OK', motivo: 'já estava tudo preenchido', antes, fills };

    // ajusta o calendário (senão ele reaplica data errada) e o dado do processo
    Object.entries(fills).forEach(([k, v]) => {
      const dt = window.moment(v, 'DD/MM/YYYY HH:mm').toDate();
      document.querySelectorAll(`input[ng-model="processo.${k}"]`).forEach(el => { try { window.jQuery(el).datepicker('setDate', dt); } catch (e) { } });
    });
    sc.$apply(() => Object.entries(fills).forEach(([k, v]) => {
      p[k] = window.moment(v, 'DD/MM/YYYY HH:mm').utc().format('YYYY-MM-DDTHH:mm:ss.SSS[+0000]');
    }));
    await sleep(400);

    const btn = [...document.querySelectorAll('a,button,div,span')]
      .find(e => e.innerText && e.innerText.trim() === 'Salvar' && e.offsetParent && e.children.length < 3);
    if (!btn) throw new Error('botão Salvar não encontrado');
    btn.click();
    await sleep(4500);
    return { resultado: 'SALVO', antes, fills };
  }

  // ---------- AÉREO: entrega da carga no CCT Aéreo (Portal Único) ----------
  async function consultarCctAereo(item) {
    const api = 'https://api.sigraweb.com';
    const t = (await $http().post(`${api}/empresa/${EMPRESA}/importacao/${item.id}/cct-aereo?detalhe=true`)).data;
    if (!t || !t.id) throw new Error('o Sigraweb não aceitou a consulta ao CCT Aéreo');
    let st = null;
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      st = (await $http().get(`${api}/usuario/${t.idUsuario}/tarefa/status/${t.id}`)).data;
      if (st && (st.progresso >= 100 || st.progresso < 0)) break;
    }
    if (!st || !(st.progresso >= 100)) return { ok: false, motivo: 'CCT Aéreo: ' + ((st && st.status) || 'sem resposta em 2 min') };
    await sleep(800);
    const p = (await $http().get(`${api}/empresa/${EMPRESA}/importacao/${item.id}`)).data || {};
    const c = p.cct || {};
    return { ok: true, estoque: c.situacaoEstoque || '', dt: c.dtSituacaoEstoque || null };
  }

  // data em que o feed do processo registrou "Situação alterada, Desembaraçada Carga Entregue"
  async function dataNoFeed(id) {
    try {
      const achados = [];
      for (let pg = 0; pg < 4; pg++) {
        const L = (await $http().get(`https://api.sigraweb.com/noticias/generico/com.sigraweb.importacao.domain.ImpProcesso/${id}?pagina=${pg}`)).data;
        if (!Array.isArray(L) || !L.length) break;
        L.forEach(x => {
          const txt = [x.texto, x.titulo, x.extraJson && x.extraJson.extra, x.extra].filter(Boolean).join(' ').replace(/<[^>]+>/g, ' ');
          const d = x.dtEvento || x.dtCriacao || x.data;
          if (/carga\s+entregue/i.test(txt) && !/aguardando/i.test(txt) && d) achados.push(d);
        });
      }
      if (!achados.length) return null;
      achados.sort((a, b) => window.moment(a).valueOf() - window.moment(b).valueOf());
      return window.moment(achados[0]).format('DD/MM/YYYY HH:mm');
    } catch (e) { return null; }
  }

  async function baixaAereo(item) {
    let sc = await abrirProcesso(item.id);
    let p = sc.processo;
    const st = String(p.status || '');
    if (!/desembara/i.test(st)) return { resultado: 'PULADO', motivo: `status no processo: ${st}` };
    const entregue = /carga entregue/i.test(st) && !/aguardando/i.test(st);
    let dataEnt = null, origem = '';
    if (entregue) {
      const sit = (p.situacoes || []).filter(x => /carga entregue/i.test(x.situacao || '') && !/aguardando/i.test(x.situacao || '') && x.dtConsulta)
        .sort((a, b) => String(a.dtConsulta).localeCompare(String(b.dtConsulta)))[0];
      if (sit) { dataEnt = window.moment(sit.dtConsulta).format('DD/MM/YYYY HH:mm'); origem = 'Situação no Portal Único'; }
      else if (/a[ée]re/i.test(item.modal || '')) {
        log(`🛫 ${item.codigo}: sem a situação "carga entregue" registrada; consultando o CCT Aéreo...`);
        const c = await consultarCctAereo(item);
        if (c.ok && /entregue/i.test(c.estoque) && c.dt) { dataEnt = window.moment(c.dt).format('DD/MM/YYYY HH:mm'); origem = 'Entrega no CCT Aéreo'; }
        sc = await abrirProcesso(item.id); p = sc.processo;
      }
      if (!dataEnt) {
        const f = await dataNoFeed(item.id);
        if (f) { dataEnt = f; origem = 'Feed do processo (situação alterada)'; }
      }
    }
    const antes = {}; TODOS.forEach(k => (antes[k] = fmt(p[k])));
    const fills = calcularPreenchimento(p) || {};
    if (dataEnt) CAMPOS_DES.forEach(k => { if (!p[k]) fills[k] = dataEnt; });
    const obs = entregue && !dataEnt ? 'carga entregue, mas sem data no Portal: só o Pré-registro foi completado' : '';
    if (!Object.keys(fills).length) return { resultado: 'OK', motivo: obs || 'já estava tudo preenchido', antes, fills, entregaPortal: dataEnt ? `${dataEnt} (${origem})` : '' };
    Object.entries(fills).forEach(([k, v]) => {
      const dt = window.moment(v, 'DD/MM/YYYY HH:mm').toDate();
      document.querySelectorAll(`input[ng-model="processo.${k}"]`).forEach(el => { try { window.jQuery(el).datepicker('setDate', dt); } catch (e) { } });
    });
    sc.$apply(() => Object.entries(fills).forEach(([k, v]) => {
      p[k] = window.moment(v, 'DD/MM/YYYY HH:mm').utc().format('YYYY-MM-DDTHH:mm:ss.SSS[+0000]');
    }));
    await sleep(400);
    const btn = [...document.querySelectorAll('a,button,div,span')]
      .find(e => e.innerText && e.innerText.trim() === 'Salvar' && e.offsetParent && e.children.length < 3);
    if (!btn) throw new Error('botão Salvar não encontrado');
    btn.click();
    await sleep(4500);
    return { resultado: 'SALVO', antes, fills, entregaPortal: dataEnt ? `${dataEnt} (${origem})` : '', motivo: obs, camposConferir: entregue && dataEnt ? TODOS : CAMPOS };
  }

  // ---------- CONFERENTE ----------
  async function conferir(item, campos = CAMPOS) {
    const sc = await abrirProcesso(item.id);
    const p = sc.processo;
    const depois = {}; TODOS.forEach(k => (depois[k] = fmt(p[k])));
    const vazios = campos.filter(k => !p[k]).map(k => NOMES[k]);
    return { ok: vazios.length === 0, depois, vazios };
  }

  // ---------- loop principal ----------
  async function rodar() {
    if (estado.rodando) return;
    // fila vazia ou com mais de 2 horas: faz uma triagem nova antes de começar
    if (!estado.fila.length || !estado.triadoEm || Date.now() - estado.triadoEm > 2 * 3600 * 1000) await triar();
    estado.rodando = true; save(estado); render();
    let errosSeguidos = 0, feitosNessaRodada = 0;

    while (estado.rodando && estado.fila.length) {
      if (estado.limite && feitosNessaRodada >= estado.limite) { log(`⏸️ Limite de ${estado.limite} atingido.`); break; }
      const item = estado.fila[0];
      log(`✍️ ${item.codigo} (${item.importador})...`);
      const reg = { ...item, quando: new Date().toLocaleString('pt-BR') };
      try {
        if (item.tipo === 'aguardando') {
          const s = await atualizarSituacao(item);
          reg.situacao = `${s.antes} → ${s.depois}`;
          if (!s.ok) {
            reg.resultado = 'PULADO'; reg.motivo = s.motivo;
            estado.feitos.push(reg); estado.fila.shift(); feitosNessaRodada++; save(estado); errosSeguidos = 0;
            log(`⏭️ ${item.codigo}: PULADO — ${s.motivo}`); render();
            continue;
          }
          log(`🔄 ${item.codigo}: situação atualizada para "${s.depois}". Dando baixa...`);
        }
        const r = item.tipo === 'embarque' ? await preencherEmbarque(item) : item.tipo === 'aereo' ? await baixaAereo(item) : await preencherESalvar(item);
        Object.assign(reg, r);
        if (r.resultado === 'SALVO') {
          const c = await conferir(item, item.tipo === 'embarque' ? CAMPOS_EMB : item.tipo === 'aereo' ? (r.camposConferir || CAMPOS) : CAMPOS);
          reg.depois = c.depois;
          reg.resultado = c.ok ? 'OK' : 'ERRO';
          if (!c.ok) reg.motivo = 'continua vazio: ' + c.vazios.join(', ');
        }
        errosSeguidos = reg.resultado === 'ERRO' ? errosSeguidos + 1 : 0;
      } catch (e) {
        reg.resultado = 'ERRO'; reg.motivo = e.message; errosSeguidos++;
      }
      estado.feitos.push(reg); estado.fila.shift(); feitosNessaRodada++; save(estado);
      log(`${reg.resultado === 'OK' ? '✅' : reg.resultado === 'PULADO' ? '⏭️' : '❌'} ${item.codigo}: ${reg.resultado}${reg.motivo ? ' — ' + reg.motivo : ''}`);
      render();
      if (errosSeguidos >= MAX_ERROS_SEGUIDOS) { log(`🛑 ${MAX_ERROS_SEGUIDOS} erros seguidos: parei por segurança. Veja o relatório.`); break; }
    }
    estado.rodando = false; save(estado); render();
    location.hash = URL_FOLLOWUP;
    log('📋 Rodada encerrada. Baixe o relatório.');
  }

  // ---------- RELATOR ----------
  function relatorio() {
    const cab = ['Processo', 'Importador', 'Tipo', 'Status DUIMP', 'Situação atualizada (antes → depois)', 'Data do BL usada', 'Data carga entregue (Portal)', 'Resultado', 'Motivo', 'Quando',
      ...TODOS.map(k => NOMES[k] + ' (antes)'), ...TODOS.map(k => NOMES[k] + ' (depois)'), 'Campos preenchidos pelo robô'];
    const linhas = estado.feitos.map(f => [
      f.codigo, f.importador, { entregue: 'Carga entregue', aguardando: 'Aguardando entrega', embarque: 'Ag. Embarque', aereo: 'Ag. Lib. Carregamento' }[f.tipo] || '', f.statusDuimp || '', f.situacao || '', f.dataBl || '', f.entregaPortal || '', f.resultado, f.motivo || '', f.quando,
      ...TODOS.map(k => (f.antes || {})[k] || ''), ...TODOS.map(k => (f.depois || {})[k] || ''),
      Object.entries(f.fills || {}).map(([k, v]) => `${NOMES[k]}=${v}`).join(' | ')
    ]);
    const csv = '' + [cab, ...linhas].map(l => l.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `Relatorio Baixa Follow-Up ${window.moment().format('YYYY-MM-DD HHmm')}.csv`;
    a.click();
  }

  // ---------- painel ----------
  let logs = [];
  function log(t) { logs.unshift(`[${new Date().toLocaleTimeString('pt-BR')}] ${t}`); logs = logs.slice(0, 60); render(); console.log('[Robô Follow-Up]', t); }

  function render() {
    const box = document.getElementById('robo-fu');
    if (!box) return;
    const ok = estado.feitos.filter(f => f.resultado === 'OK').length;
    const pul = estado.feitos.filter(f => f.resultado === 'PULADO').length;
    const err = estado.feitos.filter(f => f.resultado === 'ERRO').length;
    box.querySelector('.rf-stats').innerHTML =
      `Na fila: <b>${estado.fila.length}</b> · ✅ OK: <b>${ok}</b> · ⏭️ Pulados: <b>${pul}</b> · ❌ Erros: <b>${err}</b><br>` +
      `Status: <b>${estado.rodando ? 'trabalhando…' : 'parado'}</b>`;
    box.querySelector('.rf-log').textContent = logs.join('\n');
  }

  function montarPainel() {
    if (document.getElementById('robo-fu')) return;
    const box = document.createElement('div');
    box.id = 'robo-fu';
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;width:360px;background:#fff;border:2px solid #5b21b6;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.25);font:12px/1.4 Segoe UI,Arial;color:#222';
    box.innerHTML = `
      <div style="background:#5b21b6;color:#fff;padding:8px 10px;border-radius:7px 7px 0 0;display:flex;justify-content:space-between;align-items:center">
        <b>🤖 Robô Baixa Follow-Up</b><span class="rf-min" style="cursor:pointer">—</span></div>
      <div class="rf-body" style="padding:10px">
        <div class="rf-stats" style="margin-bottom:8px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <button class="rf-b" data-a="triar">🔎 Triagem</button>
          <button class="rf-b" data-a="rodar">▶️ Iniciar</button>
          <button class="rf-b" data-a="pausar">⏸️ Pausar</button>
          <button class="rf-b" data-a="relatorio">📋 Relatório</button>
          <button class="rf-b" data-a="zerar">🗑️ Zerar</button>
        </div>
        <label>Processar no máximo <input class="rf-lim" type="number" min="0" value="${estado.limite || 0}" style="width:60px"> por rodada (0 = todos)</label><br>
        <label><input class="rf-auto" type="checkbox" ${estado.auto ? 'checked' : ''}> Automático nos horários <input class="rf-hor" value="${estado.horarios || '07:30,12:30,16:30'}" style="width:120px"></label>
        <div style="color:#777">No automático, deixe uma aba do Sigraweb só para o robô (ele abre os processos nela).</div>
        <pre class="rf-log" style="margin:8px 0 0;max-height:180px;overflow:auto;background:#f5f3ff;padding:6px;border-radius:6px;white-space:pre-wrap"></pre>
      </div>`;
    document.body.appendChild(box);
    box.querySelectorAll('.rf-b').forEach(b => (b.style.cssText = 'border:1px solid #5b21b6;background:#ede9fe;color:#3b0764;border-radius:6px;padding:4px 8px;cursor:pointer'));
    box.querySelector('.rf-min').onclick = () => { const b = box.querySelector('.rf-body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    box.querySelector('.rf-lim').onchange = e => { estado.limite = parseInt(e.target.value, 10) || 0; save(estado); };
    box.querySelector('.rf-auto').onchange = e => { estado.auto = e.target.checked; save(estado); log(estado.auto ? `⏰ Automático ligado: ${estado.horarios}` : '⏰ Automático desligado.'); };
    box.querySelector('.rf-hor').onchange = e => { estado.horarios = e.target.value; save(estado); };
    box.addEventListener('click', async e => {
      const a = e.target.dataset && e.target.dataset.a; if (!a) return;
      try {
        if (a === 'triar') await triar();
        if (a === 'rodar') await rodar();
        if (a === 'pausar') { estado.rodando = false; save(estado); log('⏸️ Vou parar após o processo atual.'); }
        if (a === 'relatorio') relatorio();
        if (a === 'zerar' && confirm('Zerar fila e histórico do robô? (não mexe no Sigraweb)')) { estado = novoEstado(); save(estado); logs = []; render(); }
      } catch (err) { log('❌ ' + err.message); }
    });
    if (estado.rodando) { estado.rodando = false; save(estado); log('A página recarregou no meio da rodada. Clique em ▶️ Iniciar para continuar de onde parou.'); }
    render();
  }

  // ---------- automático: roda sozinho nos horários, uma aba por vez ----------
  const ABA = Math.random().toString(36).slice(2), LOCK = 'roboBaixaFollowUp_lock';
  function pegarTrava() {
    try {
      const l = JSON.parse(localStorage.getItem(LOCK) || 'null');
      if (l && l.ate > Date.now() && l.aba !== ABA) return false;
      localStorage.setItem(LOCK, JSON.stringify({ aba: ABA, ate: Date.now() + 10 * 60000 }));
      return true;
    } catch (e) { return true; }
  }
  setInterval(async () => {
    if (!estado.auto || estado.rodando || !document.getElementById('robo-fu')) return;
    const agora = new Date(), dia = window.moment().format('YYYY-MM-DD'), hm = window.moment().format('HH:mm');
    estado.rodadasAuto = estado.rodadasAuto || {};
    const h = String(estado.horarios || '').split(',').map(x => x.trim()).filter(Boolean).find(x => hm >= x && !estado.rodadasAuto[dia + ' ' + x]);
    if (!h || !pegarTrava()) return;
    Object.keys(estado.rodadasAuto).forEach(k => { if (k.slice(0, 10) < dia) delete estado.rodadasAuto[k]; });
    estado.rodadasAuto[dia + ' ' + h] = true; save(estado);
    log(`⏰ Rodada automática das ${h}.`);
    const renova = setInterval(pegarTrava, 60000);
    try { await triar(); await rodar(); } catch (e) { log('❌ ' + e.message); }
    clearInterval(renova); try { localStorage.removeItem(LOCK); } catch (e) { }
  }, 60000);

  const esperar = setInterval(() => {
    if (window.angular && window.moment && window.jQuery && document.body && /sigraweb/.test(location.host)) {
      try { ng().element(document.body).injector(); } catch (e) { return; }
      clearInterval(esperar); montarPainel();
    }
  }, 1000);
})();
