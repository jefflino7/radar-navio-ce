"""Roda os 3 robôs em sequência no mesmo processo Python.
Assim a lista de processos do Firestore é lida uma vez só por execução (economia da cota gratuita)."""
import os
import sys

import comum as C
import robo_porto_santos
import robo_sigraweb
import robo_vigia
import email_ce
import email_fila


def rodar(nome, mod):
    try:
        return mod.executar() or 0
    except Exception as e:
        C.log(nome, "ERRO", e)
        try:
            C.status_robo(nome, False, f"Erro: {e}")
        except Exception:
            pass
        return 1


INTERVALO_MIN = 45   # duas rodadas pesadas com menos de 45 min de diferença: a segunda não roda


def rodou_ha_pouco():
    """O cron-job.org e o agendamento reserva do GitHub podem disparar quase juntos: só a primeira rodada lê o banco.
    Custa 1 leitura. FORCAR=1 (rodar na mão) ignora a trava."""
    if os.environ.get("FORCAR") == "1":
        return False
    ref = C.db().collection(C.COL_ROBOS).document("_rodada")
    snap = ref.get()
    ult = (snap.to_dict() or {}).get("inicio", 0) if snap.exists else 0
    if C.agora_ms() - ult < INTERVALO_MIN * 60000:
        C.log("rodada", f"outra rodada começou há {(C.agora_ms() - ult) // 60000} min: pulando para economizar a cota")
        return True
    ref.set({"inicio": C.agora_ms()}, merge=True)
    return False


if __name__ == "__main__":
    if rodou_ha_pouco():
        sys.exit(0)
    C.CACHE_ATIVOS = True
    r1 = rodar(robo_porto_santos.ROBO, robo_porto_santos)
    r2 = rodar(robo_sigraweb.ROBO, robo_sigraweb)
    r3 = rodar(robo_vigia.ROBO, robo_vigia)
    r4 = rodar(email_ce.ROBO, email_ce)
    r5 = rodar(email_fila.ROBO, email_fila)
    sys.exit(1 if (r1 or r2 or r3 or r4 or r5) else 0)
