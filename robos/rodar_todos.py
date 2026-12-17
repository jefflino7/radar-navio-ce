"""Roda os 3 robôs em sequência no mesmo processo Python.
Assim a lista de processos do Firestore é lida uma vez só por execução (economia da cota gratuita)."""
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


if __name__ == "__main__":
    C.CACHE_ATIVOS = True
    r1 = rodar(robo_porto_santos.ROBO, robo_porto_santos)
    r2 = rodar(robo_sigraweb.ROBO, robo_sigraweb)
    r3 = rodar(robo_vigia.ROBO, robo_vigia)
    r4 = rodar(email_ce.ROBO, email_ce)
    r5 = rodar(email_fila.ROBO, email_fila)
    sys.exit(1 if (r1 or r2 or r3 or r4 or r5) else 0)
