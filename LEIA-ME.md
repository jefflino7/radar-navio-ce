# Radar Navio/CE Mercante: como colocar no ar (custo zero, sem créditos do Claude)

Depois de implantado, o Radar roda sozinho. Os robôs são programas Python comuns: não usam IA nem créditos do Claude e não dependem de nenhum computador ligado.

```
GitHub Actions (servidor grátis, a cada 30 min, das 6h às 23h)
   ├─ Robô Porto de Santos ── lista oficial de navios esperados (ETA, terminal, IMO, viagem)
   ├─ Robô Sigraweb ───────── API oficial do Sigraweb (lê CE, chegada, presença, registro;
   │                          grava a Previsão de Chegada só depois de aprovada)
   └─ Robô Vigia ──────────── pendências, CE atrasada, robôs parados, limpeza
        │
        ▼
Firebase / Firestore (projeto aduana-sistemas, o mesmo do Radar do Canal)
        │
        ▼
Painel (GitHub Pages) ── colaboradores: alertas, pop-ups, aprovação, histórico
Telegram (opcional) ──── o mesmo robô do Radar do Canal avisa a equipe
```

## Arquivos
| Arquivo | Para que serve |
|---|---|
| `index.html` | o painel |
| `firebase-config.js` | colar o firebaseConfig (passo 2) |
| `firestore-regras-adicionar.txt` | regras do banco (passo 3) |
| `robos/` | os três robôs + `requirements.txt` |
| `.github/workflows/robos.yml` | o agendamento dos robôs no GitHub |
| `testes/teste_robos.py` | teste offline dos robôs (Firestore e Sigraweb simulados) |
| `tampermonkey/sigraweb-radar-navio-ce.user.js` | script do Sigraweb ⇄ Radar |

## Passo a passo

1. **Repositório**: crie no GitHub o repositório **público** `radar-navio-ce` e suba todos os arquivos. Ele precisa ser público porque o Actions é ilimitado e grátis em repositório público. Nenhum dado de processo nem senha fica no código: os dados ficam no Firebase e as chaves ficam nos *Secrets*.
2. **Firebase no painel**: em `firebase-config.js`, cole o mesmo firebaseConfig do Radar do Canal. O login é o mesmo dos seus sistemas.
3. **Regras**: Firebase Console › Firestore › Regras › acrescente o conteúdo de `firestore-regras-adicionar.txt` › Publicar.
4. **Chave dos robôs**: Firebase Console › Configurações do projeto › Contas de serviço › *Gerar nova chave privada*. Abra o .json no Bloco de Notas e copie todo o texto. No GitHub: repositório › Settings › Secrets and variables › Actions › *New repository secret*, com nome `FIREBASE_SA` e o texto como valor. Depois apague o .json do computador.
5. **Sigraweb (opcional, mas é o que liga a integração)**: peça ao administrador do Sigraweb a **api-key** e crie o secret `SIGRAWEB_API_KEY`. Deixe a gravação desligada nas primeiras semanas. Quando os testes estiverem bons, crie `SIGRAWEB_ESCRITA` com valor `1`.
6. **Telegram (opcional)**: crie os secrets `TELEGRAM_TOKEN` e `TELEGRAM_CHAT_ID` (podem ser os mesmos do Radar do Canal).
7. **Ligar os robôs**: aba *Actions* › habilitar › *Robôs do Radar Navio/CE Mercante* › *Run workflow*. Depois disso eles rodam sozinhos a cada 30 min.
8. **Painel**: Settings › Pages › Branch `main` / root. O endereço fica parecido com `jefflino7.github.io/radar-navio-ce`.
9. **Processos**: no painel, aba *Robôs e dados* › *Importar do Sigraweb* (CSV da lista de Processos de Importação). Inclua a coluna **ID Sigra**, que é o número da URL do processo (ex.: MI-26/0001 → 1000001). Sem ela, o Robô Sigraweb não consegue ler o processo.

## Script do Sigraweb (Tampermonkey)
O script coloca um botão **⇄ Radar Navio/CE** no canto inferior esquerdo do Sigraweb. Ele lê, com o seu login do Sigraweb, os processos marítimos (MI) da lista que estiver aberta: importador, CNPJ, ID Sigra, **Nome do Veículo**, Doc. Carga/BL, CE Mercante, contêineres, previsão de chegada, chegada, Marinha Mercante, presença de carga e registro. Depois grava tudo no Radar.

1. Instale a extensão **Tampermonkey** no Chrome.
2. Abra `https://jefflino7.github.io/radar-navio-ce/tampermonkey/sigraweb-radar-navio-ce.user.js` e clique em **Instalar**.
3. No Sigraweb: Importação › Processos › escolha a aba (por exemplo, Ag. Chegada) › botão **⇄ Radar Navio/CE** › entre com o login do Radar › **Sincronizar processos marítimos desta lista**.
4. Opcional: marque **Sincronizar sozinho a cada 30 min** para manter a aba da lista aberta sincronizando.

Como os dois sistemas se alimentam:
| Situação | O que acontece |
|---|---|
| CE preenchida no Sigraweb, vazia no Radar | vai para o Radar e gera o alerta "CE Mercante localizada" |
| CE digitada no Radar, vazia no Sigraweb | o Robô Sigraweb grava pela API (com a api-key e `SIGRAWEB_ESCRITA=1`); até lá, o script mostra a CE com o botão "Pôr no campo CE" |
| CE diferente nos dois | pendência "CE diferente entre Sigraweb e Radar"; nada é sobrescrito |
| Navio do Sigraweb diferente do Radar | pendência de possível transbordo; nada é sobrescrito |
| Previsão de chegada | entra no Radar se ele ainda não tiver; depois quem acompanha é o Robô Porto de Santos, e a mudança só volta ao Sigraweb com aprovação |

## Usuários e perfis
Só o administrador (`internacional@aduana.org`) vê a aba **Usuários**. Ali ele cadastra o colaborador (nome, e-mail, senha inicial e perfil), bloqueia ou libera o acesso e envia o e-mail de troca de senha. Os perfis são:
- **Administrador:** faz tudo.
- **Operacional:** aprova ETA, resolve pendências, importa processos e usa o script.
- **Consulta:** só visualiza.

Quem não está na lista não entra, mesmo que tenha login no Radar do Canal. As regras do Firestore (`firestore-regras-adicionar.txt`) garantem isso também fora do painel.

## Regras de segurança aplicadas
- Nada é gravado no Sigraweb sem a aprovação de uma pessoa no painel; quem aprovou fica registrado.
- Toda mudança de previsão guarda o valor anterior, o novo, a fonte e a hora.
- Divergência entre fontes vira pendência e não gera atualização automática.
- Um navio que aparece duas vezes na lista do Porto (escala ambígua) vira pendência.
- Navio do BL diferente do cadastrado (transbordo) vira pendência.
- O vínculo entre navio e processo é feito por processo, nunca só pelo navio. Cada processo tem o seu alerta.
- O histórico não pode ser editado nem apagado pelo painel.

## Custos
GitHub (repositório público + Actions + Pages): R$ 0. Firebase (plano Spark gratuito): R$ 0 neste volume. Fontes usadas: Porto de Santos (pública) e API do Sigraweb (já contratada). Créditos do Claude: nenhum.
