"""E-mail "CE Mercante localizada": o robô envia sozinho pela conta noreply@aduana.org (SMTP da Locaweb).

Envia um e-mail por processo quando a CE é localizada (Siscomex Carga, Sigraweb ou painel).
Destinatários: configurados no painel (aba Usuários › E-mails de aviso de CE), no documento ra_config/emails.
A senha da conta fica só no segredo SMTP_SENHA do GitHub.
"""
import html
import os
import smtplib
import ssl
import sys
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

import comum as C

ROBO = "Robô E-mail CE"
COL_CFG = "ra_config"
JANELA_MS = 24 * 3600 * 1000          # só CE localizada nas últimas 24 h (não manda e-mail de CE antiga)
LIMITE_POR_RODADA = 40
PADRAO = {"cePara": ["operacionalimp@aduana.org"], "ceCc": ["internacional@aduana.org"], "ceAtivo": True}
RADAR_URL = "https://jefflino7.github.io/radar-navio-ce/"
F = "font-family:Calibri,'Segoe UI',Arial,sans-serif;"

# para os testes trocarem o envio
enviar_smtp = None


def config(db):
    d = db.collection(COL_CFG).document("emails").get()
    cfg = dict(PADRAO)
    if d.exists:
        cfg.update({k: v for k, v in (d.to_dict() or {}).items() if v is not None})
    limpa = lambda l: [e.strip().lower() for e in (l or []) if "@" in str(e)]
    for k in ("cePara", "ceCc", "aereoPara", "aereoCc"):
        cfg[k] = limpa(cfg.get(k))
    return cfg


def _e(s):
    return html.escape(str(s or ""))


def situacao_sigraweb(p):
    if p.get("ceGravadaSigrawebEm"):
        return "CE gravada no Sigraweb pelo robô ✓"
    if (p.get("sigra") or {}).get("ceMercante") and not p.get("cePendenteSigraweb"):
        return "CE já está no Sigraweb ✓"
    return "Pendente: o robô do Sigraweb grava na próxima rodada"


def montar(p):
    cod, imp, ce = p.get("codigo", p["_id"]), p.get("importador", ""), p.get("ceMercante", "")
    navio = " · ".join(x for x in [p.get("navio", ""), f"IMO {p['imo']}" if p.get("imo") else "", p.get("bandeira", "")] if x)
    eta = C.fmt(p.get("etaAtual")) if p.get("etaAtual") else ""
    if eta and p.get("terminalPorto"):
        eta += f" · terminal {p['terminalPorto']}"
    sit = p.get("ceSituacao", "")
    if sit and p.get("ceSituacaoEm"):
        sit += f" em {C.fmt(p['ceSituacaoEm'])}"
    linhas = [("Processo", f"{cod} (Marítimo)"), ("Importador", imp), ("BL / Doc. Carga", p.get("bl") or p.get("docCarga")),
              ("Navio", navio), ("Navio do manifesto", p.get("ceEmbarcacao") if p.get("ceEmbarcacao") and C.norm(p.get("navio")) not in C.norm(p.get("ceEmbarcacao")) else ""),
              ("Manifesto", p.get("ceManifesto")), ("Previsão de chegada", eta), ("Sigraweb", situacao_sigraweb(p)),
              ("Responsável", p.get("responsavelNome"))]
    assunto = f"[Marítimo] CE Mercante localizada – {cod}" + (f" – {imp}" if imp else "")
    fonte = p.get("ceFonte") or "Sigraweb"
    tr = "".join(
        f'<tr><td style="{F}padding:9px 14px;border-bottom:1px solid #e9ecf5;color:#5f6787;font-size:13px;width:170px;vertical-align:top">{_e(k)}</td>'
        f'<td style="{F}padding:9px 14px;border-bottom:1px solid #e9ecf5;color:#18203f;font-size:14px;font-weight:bold">{_e(v)}</td></tr>'
        for k, v in linhas if v)
    corpo_html = f"""<div style="background:#f3f5fa;padding:24px 0"><table role="presentation" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e3e7f1">
<tr><td style="background:#0a2540;padding:14px 22px;{F}color:#ffffff;font-size:15px;font-weight:bold">Radar Navio/CE Mercante <span style="font-weight:normal;opacity:.8">· Aduana Projetos</span></td></tr>
<tr><td style="padding:22px 22px 6px;{F}color:#18203f;font-size:14px">Prezado(a),<br><br>Informamos que a <b>CE Mercante</b> do processo abaixo foi localizada.</td></tr>
<tr><td style="padding:12px 22px"><div style="background:#14975a;border-radius:10px;padding:16px 20px">
<div style="{F}font-size:13px;color:#ffffff;opacity:.9">&#9875; CE Mercante localizada</div>
<div style="{F}font-size:30px;font-weight:bold;color:#ffffff;letter-spacing:1px">{_e(ce)}</div>
{f'<div style="{F}font-size:13px;color:#ffffff;opacity:.95">Situação no Mercante: {_e(sit)}</div>' if sit else ''}</div></td></tr>
<tr><td style="padding:6px 22px 4px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #e9ecf5;border-radius:8px;border-collapse:separate">{tr}</table></td></tr>
<tr><td style="padding:14px 22px 6px"><a href="{RADAR_URL}" style="{F}display:inline-block;background:#1769c2;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:10px 18px;border-radius:8px">Abrir no Radar Navio/CE</a></td></tr>
<tr><td style="padding:14px 22px 20px;{F}color:#7a819c;font-size:12px;border-top:1px solid #eef1f7">Fonte: {_e(fonte)}.<br>Mensagem automática do Radar Navio/CE Mercante — não responda este e-mail.</td></tr></table></div>"""
    texto = "\r\n".join(["Prezado(a),", "", "Informamos que a CE Mercante do processo abaixo foi localizada.", "",
                         f"CE MERCANTE: {ce}" + (f" ({sit})" if sit else ""), ""]
                        + [f"▸ {k}: {v}" for k, v in linhas if v]
                        + ["", f"Radar: {RADAR_URL}", f"Fonte: {fonte}.", "Mensagem automática — não responda."])
    return assunto, texto, corpo_html


def _smtp_envia(msg):
    host = os.environ.get("SMTP_HOST") or "email-ssl.com.br"
    porta = int(os.environ.get("SMTP_PORTA") or 465)
    usuario = os.environ.get("SMTP_USUARIO") or "noreply@aduana.org"
    with smtplib.SMTP_SSL(host, porta, context=ssl.create_default_context(), timeout=60) as s:
        s.login(usuario, os.environ["SMTP_SENHA"])
        s.send_message(msg)


def enviar_teste():
    """E-mail de exemplo [TESTE] só para o administrador (não marca nenhum processo)."""
    if not os.environ.get("SMTP_SENHA") and enviar_smtp is None:
        C.log(ROBO, "TESTE: falta o segredo SMTP_SENHA no GitHub")
        return 1
    remetente = os.environ.get("SMTP_USUARIO") or "noreply@aduana.org"
    para = os.environ.get("EMAIL_TESTE_PARA") or "internacional@aduana.org"
    p = {"_id": "teste", "codigo": "MI-26/0000", "importador": "IMPORTADOR EXEMPLO LTDA (TESTE)", "ceMercante": "150000000000001",
         "bl": "BL0000TESTE", "navio": "NAVIO EXEMPLO", "imo": "9000000", "bandeira": "EXEMPLO", "ceSituacao": "MANIFESTADA",
         "ceSituacaoEm": C.agora_ms(), "ceManifesto": "1500000000000", "etaAtual": C.agora_ms() + 48 * 3600 * 1000,
         "terminalPorto": "TECON", "ceGravadaSigrawebEm": 1, "ceFonte": "teste de envio (dados fictícios)"}
    assunto, texto, corpo_html = montar(p)
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = "[TESTE] " + assunto, formataddr(("Radar Navio/CE Mercante", remetente)), para
    msg["Message-ID"] = make_msgid(domain=remetente.split("@")[-1])
    msg.set_content(texto)
    msg.add_alternative(corpo_html, subtype="html")
    try:
        (enviar_smtp or _smtp_envia)(msg)
    except Exception as e:
        C.log(ROBO, "TESTE: ERRO ao enviar", type(e).__name__, e)
        return 1
    C.log(ROBO, f"TESTE: e-mail de exemplo enviado para {para}")
    return 0


def executar():
    if not os.environ.get("SMTP_SENHA") and enviar_smtp is None:
        C.log(ROBO, "sem SMTP_SENHA no GitHub; e-mails de CE desligados")
        return 0
    db = C.db()
    cfg = config(db)
    if not cfg.get("ceAtivo", True) or not cfg["cePara"]:
        C.log(ROBO, "e-mail de CE desligado ou sem destinatários no painel")
        return 0
    agora = C.agora_ms()
    remetente = os.environ.get("SMTP_USUARIO") or "noreply@aduana.org"
    envia = enviar_smtp or _smtp_envia
    enviados, erros = [], []
    for p in C.processos_ativos():
        if len(enviados) >= LIMITE_POR_RODADA:
            break
        ce = str(p.get("ceMercante") or "")
        if len(ce) != 15 or p.get("ceEmailEnviadoEm") or (p.get("ceLocalizadaEm") or 0) < agora - JANELA_MS:
            continue
        cod = p.get("codigo", p["_id"])
        assunto, texto, corpo_html = montar(p)
        msg = EmailMessage()
        msg["Subject"], msg["From"] = assunto, formataddr(("Radar Navio/CE Mercante", remetente))
        msg["To"] = ", ".join(cfg["cePara"])
        if cfg["ceCc"]:
            msg["Cc"] = ", ".join(cfg["ceCc"])
        msg["Message-ID"] = make_msgid(domain=remetente.split("@")[-1])
        msg.set_content(texto)
        msg.add_alternative(corpo_html, subtype="html")
        try:
            envia(msg)
        except Exception as e:  # um erro não para os outros
            erros.append(cod)
            C.log(ROBO, "ERRO ao enviar", cod, e)
            continue
        db.collection(C.COL_PROC).document(p["_id"]).update({"ceEmailEnviadoEm": agora})
        p["ceEmailEnviadoEm"] = agora
        C.historico(ROBO, "e-mail de CE localizada enviado", cod, f"{ce} · para {', '.join(cfg['cePara'])}")
        enviados.append(cod)
    C.status_robo(ROBO, not erros, f"{len(enviados)} e-mails de CE enviados" + (f" · {len(erros)} com erro" if erros else ""))
    C.log(ROBO, f"e-mails enviados: {len(enviados)} · erros: {len(erros)}")
    return 1 if erros and not enviados else 0


if __name__ == "__main__":
    sys.exit(enviar_teste() if "--teste" in sys.argv else executar())
