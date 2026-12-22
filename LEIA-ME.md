# Radar Navio/CE Mercante: como colocar no ar (custo zero, sem créditos do Claude)

Depois de implantado, o Radar roda sozinho. Os robôs são programas Python comuns: não usam IA nem créditos do Claude e não dependem de nenhum computador ligado.

```
GitHub Actions (servidor grátis, de hora em hora, das 6h às 23h — os 3 robôs rodam juntos em rodar_todos.py)
   ├─ Robô Porto de Santos ── lista oficial de navios esperados (ETA, terminal, IMO, viagem)
   ├─ Robô Sigraweb ───────── API oficial do Sigraweb (lê CE, chegada, presença, registro;
   │                          grava a Previsão de Chegada só depois de aprovada)
   └─ Robô Vigia ──────────── pendências, CE atrasada, robôs parados, limpeza
        │
        ▼
Firebase / Firestore (projeto próprio aduana-radar-navio, separado do Radar do Canal)
        │
        ▼
Painel (GitHub Pages) ── colaboradores: alertas, pop-ups, aprovação, histórico
Telegram (opcional) ──── o mesmo robô do Radar do Canal avisa a equipe
```

## Organização no Firebase

Conta Google: jl.sistemas.aduana. Um projeto Firebase por sistema, cada um com a sua cota gratuita diária (50 mil leituras, 20 mil gravações):

| Projeto | Sistema |
|---|---|
| `aduana-sistemas` | Radar do Canal |
| `aduana-radar-navio` | Radar Navio/CE Mercante (este repositório) |

Firestore em São Paulo (southamerica-east1), login por e-mail/senha, domínio autorizado jefflino7.github.io.

## Arquivos
| Arquivo | Para que serve |
|---|---|
| `index.html` | o painel |
| `firebase-config.js` | colar o firebaseConfig (passo 2) |
| `firestore.rules` | regras do banco (passo 3) |
| `robos/` | os três robôs + `requirements.txt` |
| `.github/workflows/robos.yml` | o agendamento dos robôs no GitHub |
| `testes/teste_robos.py` | teste offline dos robôs (Firestore e Sigraweb simulados) |
| `tampermonkey/sigraweb-radar-navio-ce.user.js` | script do Sigraweb ⇄ Radar |
| `tampermonkey/semaforico-radar-navio-ce.user.js` | script do Semafórico ⇄ Radar |
| `dados/navios.json` | cadastro de navios (IMO, nome, bandeira) |

## Passo a passo

1. **Repositório**: crie no GitHub o repositório **público** `radar-navio-ce` e suba todos os arquivos. Ele precisa ser público porque o Actions é ilimitado e grátis em repositório público. Nenhum dado de processo nem senha fica no código: os dados ficam no Firebase e as chaves ficam nos *Secrets*.
2. **Firebase no painel**: em `firebase-config.js`, cole o mesmo firebaseConfig do Radar do Canal. O login é o mesmo dos seus sistemas.
3. **Regras**: Firebase Console (projeto aduana-radar-navio) › Firestore › Regras › cole o arquivo `firestore.rules` inteiro › Publicar.
4. **Chave dos robôs**: Firebase Console › Configurações do projeto › Contas de serviço › *Gerar nova chave privada*. Abra o .json no Bloco de Notas e copie todo o texto. No GitHub: repositório › Settings › Secrets and variables › Actions › *New repository secret*, com nome `FIREBASE_SA` e o texto como valor. Depois apague o .json do computador.
5. **Sigraweb (opcional, mas é o que liga a integração)**: peça ao administrador do Sigraweb a **api-key** e crie o secret `SIGRAWEB_API_KEY`. Deixe a gravação desligada nas primeiras semanas. Quando os testes estiverem bons, crie `SIGRAWEB_ESCRITA` com valor `1`.
6. **Telegram (opcional)**: crie os secrets `TELEGRAM_TOKEN` e `TELEGRAM_CHAT_ID` (podem ser os mesmos do Radar do Canal).
7. **Ligar os robôs**: aba *Actions* › habilitar › *Robôs do Radar Navio/CE Mercante* › *Run workflow*. Depois disso eles rodam sozinhos de hora em hora.
8. **Painel**: Settings › Pages › Branch `main` / root. O endereço fica parecido com `jefflino7.github.io/radar-navio-ce`.
9. **Processos**: no painel, aba *Robôs e dados* › *Importar do Sigraweb* (CSV da lista de Processos de Importação). Inclua a coluna **ID Sigra**, que é o número da URL do processo (ex.: MI-26/0001 → 1000001). Sem ela, o Robô Sigraweb não consegue ler o processo.

## Script do Sigraweb (Tampermonkey)
O script coloca um botão **⇄ Radar Navio/CE** no canto inferior esquerdo do Sigraweb. Ele lê, com o seu login do Sigraweb, **todos os processos marítimos (MI) em andamento até o registro da DUIMP**, direto da lista interna do Sigraweb (criados nos últimos 6 meses), em qualquer tela: importador, CNPJ, ID Sigra, **Nome do Veículo**, Doc. Carga/BL, CE Mercante, contêineres, previsão de chegada, chegada, Marinha Mercante, presença de carga e registro. Depois grava tudo no Radar.

1. Instale a extensão **Tampermonkey** no Chrome.
2. Abra `https://jefflino7.github.io/radar-navio-ce/tampermonkey/sigraweb-radar-navio-ce.user.js` e clique em **Instalar**.
3. No Sigraweb, em qualquer tela: botão **⇄ Radar Navio/CE** › entre com o login do Radar › **Sincronizar agora — todos os MI em andamento**. A primeira vez traz todos (uns 2 min).
4. Marque **Robô ligado** para ele sincronizar sozinho a cada 30 min enquanto o Sigraweb estiver aberto. Nas rodadas normais ele só lê o que mudou; uma vez por dia faz a varredura completa.
5. Ficam de fora (e saem do Radar se já estiverem lá): DUIMP/DI registrada, e processos já desembaraçados, parametrizados ou entregues.

Como os dois sistemas se alimentam:
| Situação | O que acontece |
|---|---|
| CE preenchida no Sigraweb, vazia no Radar | vai para o Radar e gera o alerta "CE Mercante localizada" |
| CE digitada no Radar, vazia no Sigraweb | o Robô Sigraweb grava pela API (com a api-key e `SIGRAWEB_ESCRITA=1`); até lá, o script mostra a CE com o botão "Pôr no campo CE" |
| CE diferente nos dois | pendência "CE diferente entre Sigraweb e Radar"; nada é sobrescrito |
| Navio do Sigraweb diferente do Radar | pendência de possível transbordo; nada é sobrescrito |
| Previsão de chegada | entra no Radar se ele ainda não tiver; depois quem acompanha é o Robô Porto de Santos, e a mudança só volta ao Sigraweb com aprovação |

## Script do Siscomex Carga (consulta de CE por consignatário)

Instale: https://jefflino7.github.io/radar-navio-ce/tampermonkey/siscarga-radar-navio-ce.user.js

Para quem tem o certificado digital, numa ronda rápida de manhã:
1. Entre no Siscomex Carga com o certificado. No canto inferior direito aparece o botão **🔎 CE → Radar** (no primeiro uso, entre com o login do Radar).
2. O painel mostra a fila do dia: importadores com processos que **têm BL, não têm CE e chegam em até 15 dias** (ou sem previsão). Processo já consultado hoje não volta para a fila.
3. Clique em **Próximo importador ▶**: o script abre a Consulta de Carga por Consignatário e preenche CNPJ e período.
4. Resolva o captcha e clique em **Consultar**. O script lê todas as páginas, cruza os BLs com o Radar e grava a CE, a situação (MANIFESTADA, ATRACADA…) e o navio do manifesto com IMO. Cria o alerta "CE localizada" (vai para o Telegram) e manda para Pendências o que não bate (CE diferente, navio do manifesto diferente = possível transbordo).
5. Clique de novo em **Próximo importador ▶** até aparecer "Tudo consultado hoje ✓".

A CE segue para o Sigraweb pelo fluxo normal ("Falta no Sigraweb"). Login com certificado e captcha continuam manuais (exigência da Receita), mas passam a ser um por importador, não um por processo.

## Script do Semafórico (Tampermonkey)
Instale também `https://jefflino7.github.io/radar-navio-ce/tampermonkey/semaforico-radar-navio-ce.user.js`. Depois entre no Semafórico do jeito de sempre: o login é seu, e o Chrome pode lembrar a senha. O script não guarda a senha do Semafórico.
- O botão **⇄ Radar Navio/CE** (canto inferior direito) mostra **quantos acessos restam no mês**: verde, laranja a partir de 60% usados e vermelho a partir de 80%.
- **Sincronizar agora** lê, numa única sessão, as telas Embarcações Esperadas, Previsão de Entrada (com hora e "Conf."), Chegada na Barra (últimos 15 dias) e Embarcações Atracadas. Depois cruza pelo IMO com os processos do Radar; quando falta o IMO, usa o cadastro de navios.
- Só vale a escala a até 15 dias do ETA do processo, porque o mesmo navio faz várias viagens.
- O que ele grava no processo: chegada à barra, atracação (com armazém) e a previsão de entrada. Se a previsão diferir 12 h ou mais do ETA do Porto, gera um alerta para aprovação, e o Sigraweb só é atualizado depois de aprovado.
- No teste, as pesquisas não mudaram o contador ("Acesso 57 de 300"). Ele parece contar só os logins. Mantenha a aba aberta, com a opção "Sincronizar sozinho a cada 30 min".

## Cadastro de navios
`dados/navios.json` tem 364 navios (IMO, nome, bandeira), tirados da planilha Lista_de_Navios. O painel, o Robô Porto de Santos e o script do Semafórico usam esse cadastro para achar o IMO pelo nome, aceitando até 2 letras de diferença. Por exemplo, "ESPIRITO SANTOS EXPRESS" do Sigraweb vira IMO 9793923, que está no cadastro como "ESPIRITO SANTO EXPRESS".

## Uso no dia a dia
- **Hoje** (tela inicial): chegadas de hoje e de amanhã, o que precisa de você, barra, atracação e chegadas das últimas 24 h, e ETAs vencidos.
- **Calendário**: os próximos 14 dias com os navios e os processos. As cores mostram previsto, sem CE, na barra e atracado.
- **Buscar** (Ctrl+K ou /): acha processo, importador, navio, IMO, BL, CE, contêiner, ref. do cliente ou responsável de qualquer tela. Enter abre o processo.
- **Só meus processos** (no topo): filtra pelo analista do processo no Sigraweb, comparando o e-mail dele com o seu login.
- **Exportar Excel** (Pré-Registro): baixa a lista com os filtros aplicados.
- **Cadastro de navios** (Robôs e dados): busca, inclusão, edição, remoção e importação de planilha (IMO, Navio, Bandeira).
- **Telegram**: com os segredos `TELEGRAM_TOKEN` e `TELEGRAM_CHAT_ID` no GitHub, os robôs avisam chegada à barra, atracação, mudança de ETA, CE localizada e CE em prioridade alta. Isso inclui os alertas criados pelos scripts do Sigraweb e do Semafórico, que vão pelo Robô Vigia em até 1 hora.

## Usuários e perfis
Só o administrador (`internacional@aduana.org`) vê a aba **Usuários**. Ali ele cadastra o colaborador (nome, e-mail, senha inicial e perfil), bloqueia ou libera o acesso e envia o e-mail de troca de senha. Os perfis são:
- **Administrador:** faz tudo.
- **Operacional:** aprova ETA, resolve pendências, importa processos e usa o script.
- **Consulta:** só visualiza.

Quem não está na lista não entra. O login é separado do Radar do Canal (projetos Firebase diferentes). As regras do Firestore (`firestore.rules`) garantem isso também fora do painel.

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

## E-mail "CE Mercante localizada"

O robô do GitHub envia sozinho, de hora em hora, um e-mail por processo cuja CE foi localizada nas últimas 24 h, pela conta noreply@aduana.org (SMTP Locaweb email-ssl.com.br:465 SSL). Destinatários: painel › Usuários › "E-mails de aviso de CE" (só o administrador). Senha da conta: segredo `SMTP_SENHA` no GitHub. Cada processo recebe o aviso uma vez só.

## Robô Consultar CCT (Sigraweb) e e-mail de chegadas do aéreo

Instale: https://jefflino7.github.io/radar-navio-ce/tampermonkey/robo-consultar-cct.user.js

Consulta o CCT (aéreo pelo HAWB, marítimo pela CE) dos processos sem chegada ou sem presença, nos horários do painel (padrão 08, 10, 12, 14, 16 e 18 h). No aéreo, ao fim de cada rodada com chegada ou presença nova, deixa um resumo na fila `ra_email_fila`; o robô do GitHub envia um e-mail agrupado pela noreply@aduana.org (destinatários no painel › Usuários › E-mails de aviso). "Precisam de atenção" (sem HAWB, ETA vencido) vai uma vez por dia. Precisa entrar com o login do Radar no painel do robô.


## Robô Consultar CCT 2.0 — um robô, duas abas (Sigraweb + Portal Único)

Script único: `tampermonkey/robo-consultar-cct.user.js` (o antigo `portalunico-situacao-carga.user.js` foi substituído e pode ser removido).

- **Aba do Sigraweb:** consulta o CCT (marítimo/aéreo) nos horários, manda o resumo do aéreo por e-mail e monta a lista dos processos **aéreos** com HAWB, embarcados e sem DUIMP registrada. A lista fica guardada no próprio Tampermonkey (vale para as duas abas), sem gravar no Firebase.
- **Aba do Portal Único (logada com o certificado):** o mesmo robô (botão 🔎 CCT na barra) consulta a **Situação Atual** de cada HAWB da lista, 1×/hora das 7h às 19h ou em "Consultar agora": situação, carregamento, local, data/hora, bloqueio, PG FRETE, divergência.
- Na primeira vez, faça **uma consulta normal** em Gerenciar Cargas e abra a carga: o robô aprende o endereço da busca. Usa a sessão do próprio navegador (cookie + `X-CSRF-Token`).
- Um só login do Radar para as duas abas.
- Grava em `ra_aereo/{id Sigraweb}` só quando a situação muda (o robô do GitHub usa isso no e-mail). Mudança de situação vira aviso na `ra_email_fila`.
- Carga **Entregue** sai do acompanhamento e não aparece no e-mail.

## Robô Baixa Follow-Up (Sigraweb)

Instalar por link (atualiza sozinho): `tampermonkey/robo-baixa-follow-up.user.js`. Painel no canto inferior direito do Sigraweb. Regras no cabeçalho do script.
