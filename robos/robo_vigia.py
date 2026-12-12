"""
Robô Vigia (validador + auditor) — roda depois dos outros, sem consultar sites.

Procura situações que exigem atenção humana:
  - processo sem navio / sem ID Sigra / sem previsão de chegada;
  - CE Mercante ainda vazia faltando 10 dias ou menos para a chegada
    (prioridade alta com 5 dias ou menos);
  - ETA já passou e não há chegada registrada;
  - robôs parados há mais de 3 horas.
Também apaga do painel os alertas resolvidos há mais de 60 dias.
"""
import sys

import comum as C

ROBO = "Robô Vigia"
DIA = 24 * 3600 * 1000


def executar():
    db = C.db()
    agora = C.agora_ms()
    pend = 0
    for p in C.processos_ativos():
        cod = p.get("codigo", p["_id"])
        eta = p.get("etaAtual")
        faltam = []
        if not p.get("navio"):
            faltam.append("navio")
        if not p.get("idSigra"):
            faltam.append("ID Sigra")
        if not eta:
            faltam.append("previsão de chegada")
        if faltam:
            pend += C.alerta("pendencia", "Processo sem informações essenciais", processo=cod,
                             detalhe="Falta: " + ", ".join(faltam), chave=f"falta-{cod}-{'-'.join(faltam)}", gravidade="info")
        if eta and not p.get("ceMercante"):
            dias = (eta - agora) / DIA
            if dias <= 10:
                nivel = "5" if dias <= 5 else "10"
                pend += C.alerta("ce", f"CE Mercante não localizada — chegada em {max(0, round(dias))} dia(s)",
                                 processo=cod, navio=p.get("navio", ""),
                                 detalhe=f"Consultar no Mercante: CNPJ {p.get('cnpj', '—')} · BL {p.get('bl') or p.get('docCarga') or '—'}",
                                 chave=f"semce-{cod}-{nivel}", gravidade="erro" if nivel == "5" else "atencao")
        if eta and eta < agora - DIA and not p.get("dtChegadaBrasil") and not p.get("atracacao"):
            pend += C.alerta("pendencia", "Previsão de chegada já passou e não há chegada registrada", processo=cod,
                             navio=p.get("navio", ""), detalhe=f"ETA {C.fmt(eta)}", chave=f"atraso-{cod}-{eta}")
    for r in db.collection(C.COL_ROBOS).stream():
        d = r.to_dict()
        if d.get("nome") != ROBO and agora - (d.get("ultimaExecucao") or 0) > 3 * 3600 * 1000:
            C.alerta("erro", f"{d.get('nome')} parado há mais de 3 horas", detalhe=d.get("mensagem", ""),
                     chave=f"parado-{d.get('nome')}-{agora // DIA}", gravidade="erro")
    # Telegram: avisa alertas novos que ainda não foram enviados (ex.: criados pelos scripts do Sigraweb/Semafórico)
    enviados = 0
    if C.telegram_ativo():
        # só os alertas dos últimos 2 dias (economiza leituras da cota gratuita)
        for a in db.collection(C.COL_ALERTAS).where("criadoEm", ">=", agora - 2 * DIA).stream():
            al = a.to_dict()
            if al.get("status") != "novo" or al.get("notificado") or (al.get("criadoEm") or 0) < agora - 2 * DIA:
                continue
            importante = al.get("tipo") in ("chegada", "eta", "divergencia") or al.get("gravidade") in ("erro", "ok")
            if importante:
                linha2 = f"{C.fmt(al.get('de'))} → {C.fmt(al.get('para'))}" if al.get("de") and al.get("para") else al.get("detalhe", "")
                C.telegram(f"⚓ {al.get('titulo')}\n{al.get('processo', '')} · {al.get('navio', '')}\n{linha2}\nhttps://jefflino7.github.io/radar-navio-ce/")
                enviados += 1
            a.reference.update({"notificado": True})
    apagados = 0
    for a in db.collection(C.COL_ALERTAS).where("criadoEm", "<", agora - 60 * DIA).limit(300).stream():
        if a.to_dict().get("status") == "resolvido":
            a.reference.delete()
            apagados += 1
    C.status_robo(ROBO, True, f"{pend} novas pendências · {enviados} avisos no Telegram · {apagados} alertas antigos removidos")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(executar())
    except Exception as e:
        C.log(ROBO, "ERRO", e)
        try:
            C.status_robo(ROBO, False, f"Erro: {e}")
        finally:
            sys.exit(1)
