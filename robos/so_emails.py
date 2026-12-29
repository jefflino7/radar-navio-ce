"""Rodada leve: só a fila de e-mails (resumos do aéreo e mudanças de situação da carga).
Lê só os avisos ainda não enviados (poucas leituras), por isso pode rodar de 15 em 15 minutos sem pesar na cota."""
import sys

import email_fila

if __name__ == "__main__":
    try:
        sys.exit(email_fila.executar() or 0)
    except Exception as e:
        print("[e-mails] ERRO", e)
        sys.exit(1)
