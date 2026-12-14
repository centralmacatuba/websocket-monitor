# Central Macatuba — WebSocket Monitor

Monitor externo de disponibilidade e integridade funcional dos relays e servidores Minecraft da Central Macatuba, executado pelo GitHub Actions.

> **Estado de ativação:** o job agendado (`*/5 * * * *`) só executa na branch `principal` (`if: github.ref == 'refs/heads/principal'`). Enquanto este código não estiver na `principal`, o monitor **não** está rodando agendado e a Status Page ainda não foi publicada; o merge é o que liga o cron e a publicação a cada ciclo.

## Serviços monitorados

| Serviço | Cliente/protocolo | Verificação funcional |
|---|---|---|
| Mcraft P2P (Trystero) | `@trystero-p2p/ws-relay` + `werift` | Dois processos Trystero entram em uma sala efêmera e trocam uma ação com nonce e ACK por WebRTC. |
| EaglerCraft Relay | EaglerSPRelay v1 | Envia o `RelayPacket00Handshake` completo (tipo 0x03, versão 1 e `connectionCode` nulo codificado como ASCII8 de tamanho zero) e valida o PKT 0x69 com campos ASCII8. |
| Mcraft P2P (PeerJS legado) | `peerjs` + `werift` | Dois peers efêmeros registram-se, abrem DataChannel raw e trocam payload binário/ACK. |
| EaglerCraft Wisp | `@mercuryworkshop/wisp-js` 0.5.3 | Negocia Wisp v2 pelo cliente oficial e valida a versão negociada. |
| Minecraft Java (Paper 1.21.x) | Server List Ping (SLP) por TCP | Handshake, Status Request/Response validado por tipos e Ping/Pong correspondente, sem login. A latência inclui o estabelecimento da conexão TCP. |
| EaglerXPaper MOTD | WebSocket `accept:motd.noicon` | Valida o envelope `data` da resposta MOTD (linhas, online/máximo), sem criar sessão de jogador. |
| Mcraft WebSocket Proxy (Paper) | Túnel WebSocket binário | Executa um SLP real através do túnel até o Paper configurado. |
| MWC Proxy | API de conexão + túnel WebSocket com token | Cria túnel para destino fixo e executa o mesmo SLP pelo WebSocket. |

Cada serviço é independente. Uma falha, desativação ou ausência de configuração de um serviço não interrompe os demais. Os resultados distinguem serviços desativados, fora do horário de verificação, mal configurados e com falha.

Limites honestos das verificações: Trystero e PeerJS usam dois participantes de teste efêmeros no mesmo runner (validam sinalização e troca de dados, não NAT/TURN de um usuário real); o Wisp confirma apenas a negociação v2, sem abrir stream TCP; o EaglerSPRelay recebe somente um ping de protocolo; o SLP/MOTD confirma que o status responde, não que um jogador consegue entrar. Trystero e PeerJS usam dois participantes de teste efêmeros. A comunicação WebRTC é feita diretamente entre os processos do runner; não é usado TURN nem tráfego de jogo. A verificação Wisp confirma a negociação v2; um teste de stream TCP não é executado porque não há destino de echo de teste configurado. O EaglerSPRelay recebe somente um ping de protocolo v1; o campo `connectionCode` é nulo (ASCII8 de tamanho zero), sem criar Shared World ou código de sessão. O handshake e o pong usam strings ASCII8 de comprimento em um byte, conforme `RelayPacket00Handshake` e `RelayPacket69Pong`.

## Configuração do GitHub

Configure os toggles e intervalos em **Settings → Secrets and variables → Actions → Variables**. Configure os endpoints em **Secrets**.

### Variáveis globais

| Variable | Padrão | Descrição |
|---|---:|---|
| `WS_MONITOR_ENABLED` | `true` | Liga/desliga todo o monitor. |
| `WS_MONITOR_INTERVAL_MINUTES` | `5` | Intervalo global, em minutos. Mantém o intervalo original de cinco minutos. |

### Variáveis por serviço

| Serviço | Ativar/desativar | Intervalo individual | Secret da URL |
|---|---|---|---|
| Trystero | `MCRAFT_P2P_MONITOR_ENABLED` | `MCRAFT_P2P_MONITOR_INTERVAL_MINUTES` | `MCRAFT_P2P_WS_URL` |
| EaglerCraft Relay | `EAGLERCRAFT_RELAY_MONITOR_ENABLED` | `EAGLERCRAFT_RELAY_MONITOR_INTERVAL_MINUTES` | `EAGLERCRAFT_RELAY_WS_URL` |
| PeerJS | `MCRAFT_P2P_PEERJS_MONITOR_ENABLED` | `MCRAFT_P2P_PEERJS_MONITOR_INTERVAL_MINUTES` | `MCRAFT_P2P_PEERJS_WS_URL` |
| Wisp | `EAGLERCRAFT_WISP_MONITOR_ENABLED` | `EAGLERCRAFT_WISP_MONITOR_INTERVAL_MINUTES` | `EAGLERCRAFT_WISP_WS_URL` |
| Paper (SLP) | `MINECRAFT_PAPER_MONITOR_ENABLED` | `MINECRAFT_PAPER_MONITOR_INTERVAL_MINUTES` | — (host/porta/protocolo são Variables: `MINECRAFT_PAPER_HOST`, `MINECRAFT_PAPER_PORT`, `MINECRAFT_PAPER_PROTOCOL_VERSION`, `MINECRAFT_PAPER_EXPECTED_VERSION`) |
| EaglerXPaper | `EAGLERXPAPER_MONITOR_ENABLED` | `EAGLERXPAPER_MONITOR_INTERVAL_MINUTES` | `EAGLERXPAPER_WS_URL` |
| WebSocket Proxy Paper | `MCRAFT_WEBSOCKET_PROXY_PAPER_MONITOR_ENABLED` | `MCRAFT_WEBSOCKET_PROXY_PAPER_INTERVAL_MINUTES` | `MCRAFT_WEBSOCKET_PROXY_PAPER_WS_URL` (+ Variables `MCRAFT_WEBSOCKET_PROXY_PAPER_TARGET_HOST`, `MCRAFT_WEBSOCKET_PROXY_PAPER_TARGET_PORT`, `MCRAFT_WEBSOCKET_PROXY_PAPER_PROTOCOL_VERSION`) |
| MWC Proxy | `MWC_PROXY_MONITOR_ENABLED` | `MWC_PROXY_MONITOR_INTERVAL_MINUTES` | — (Variables `MWC_PROXY_BASE_URL`, `MWC_PROXY_URL_ROOT`, `MWC_PROXY_TARGET_HOST`, `MWC_PROXY_TARGET_PORT`, `MWC_PROXY_PROTOCOL_VERSION`) |

Para PeerJS, o caminho da URL em `MCRAFT_P2P_PEERJS_WS_URL` é usado como `path` do cliente. Uma URL sem caminho (ou com apenas `/`) usa a raiz do PeerServer, que é o padrão do PeerJS; informe um caminho explícito quando o servidor estiver publicado sob um prefixo.

São **37 Actions Variables e 10 Actions Secrets** referenciados pelo workflow do monitor: 2 variáveis globais; toggle+intervalo de cada um dos 8 serviços; destino/protocolo dos probes Minecraft; `WS_INCIDENT_CONFIRMATION_FAILURES` e `WS_MONITOR_ASSIGNEES_JSON`; e as notificações externas (5 variáveis e 4 secrets). Os secrets são as URLs de Trystero, EaglerCraft Relay, PeerJS, Wisp, EaglerXPaper e WebSocket Proxy Paper, mais as credenciais de notificação. Se um toggle individual não for definido, o serviço é habilitado automaticamente quando seu destino está configurado (secret de URL, host do Paper ou URL base do MWC); sem destino, ele fica desabilitado por padrão. Se o toggle for explicitamente `true` sem destino, a execução reporta erro de configuração. Se o intervalo individual estiver vazio ou inválido, será herdado o intervalo global. Já portas e versões de protocolo configuradas explicitamente com valor inválido (zero, não numérico ou porta acima de 65535) são erro de configuração — o monitor não substitui silenciosamente pelo padrão, para não sondar outro servidor. Sem nenhum serviço habilitado, o workflow falha por desenho (`WS_MONITOR_REQUIRE_ENABLED_SERVICE=true`, fixo no workflow).

Os intervalos são em minutos inteiros positivos. O workflow agenda um tick a cada cinco minutos (menor intervalo suportado pelo agendador do GitHub). Para tolerar atrasos do agendador, o monitor aceita a execução durante os primeiros cinco minutos após cada limite de intervalo; não depende do início exato no minuto do cron. Intervalos menores que cinco minutos são arredondados para cinco; os demais são arredondados para o próximo múltiplo de cinco. A agenda do GitHub Actions é best-effort e não garante precisão temporal. A execução manual força todos os serviços habilitados, ignorando os intervalos.

Exemplos:
- Definir `WS_MONITOR_ENABLED=false` pausa tudo.
- Definir `WS_MONITOR_INTERVAL_MINUTES=10` verifica todos os serviços habilitados a cada dez minutos, salvo sobrescrita individual.
- Definir `MCRAFT_P2P_PEERJS_MONITOR_ENABLED=true` e cadastrar `MCRAFT_P2P_PEERJS_WS_URL` ativa PeerJS.
- Definir `EAGLERCRAFT_WISP_MONITOR_INTERVAL_MINUTES=15` faz Wisp executar a cada quinze minutos.

### URLs

- Trystero e EaglerCraft Relay: URL WebSocket completa (`wss://...`).
- PeerJS: URL base HTTP(S) ou WS(S) do servidor PeerJS, incluindo o caminho configurado (normalmente `/peerjs`). O parâmetro `key` pode ser incluído na URL se o servidor usar uma chave diferente da padrão.
- Wisp: URL WebSocket completa incluindo o caminho Wisp configurado (por exemplo, `wss://host/caminho/`).
- Paper: `MINECRAFT_PAPER_HOST` (Variable) e, opcionalmente, porta/protocolo/versão esperada.
- EaglerXPaper e WebSocket Proxy Paper: URL WebSocket completa em secret; o proxy também exige host/porta de destino em Variables.
- MWC Proxy: `MWC_PROXY_BASE_URL` precisa ser `https://` ou `wss://` (o token do túnel trafega nessa conexão); `http://`/`ws://` só é aceito em loopback, para testes locais.

Não inclua credenciais ou tokens nas URLs. Os logs não imprimem endpoints, payloads, IDs temporários ou mensagens recebidas.

**Atenção a URLs de Preview do Render:** URLs geradas para pull requests são temporárias e podem deixar de existir quando o PR é encerrado. Elas são úteis para validar uma branch em execução, mas não devem ser tratadas como endpoint de produção. Para monitoramento de produção, use a URL do serviço principal somente depois que o deploy principal estiver concluído e saudável.

## Incidentes, histórico e notificações

O workflow usa o próprio GitHub como backend, sem servidor, banco de dados ou serviço pago adicional:

- Quando um probe falha após todas as tentativas, o monitor registra a amostra. O serviço só é considerado indisponível e gera uma issue `[WebSocket Monitor][DOWN]` após atingir o limite configurável de falhas consecutivas (duas por padrão), igual ao critério usado para abrir incidentes e disparar notificações. A issue funciona como alerta e registro do início do incidente.
- Enquanto o serviço continuar indisponível, a mesma issue permanece aberta; verificações subsequentes não criam alertas duplicados.
- Quando o probe volta a funcionar, o monitor comenta a recuperação e fecha a issue. O histórico de issues preserva início, recuperação e duração do incidente.
- Cada verificação de protocolo efetivamente executada é registrada como uma amostra compacta em um comentário diário por serviço na issue de métricas. Cada amostra contém timestamp, resultado, duração total do probe, número de tentativas e categoria estável de falha (quando houver).
- As amostras são atualizadas por comentário, sem criar um commit a cada cinco minutos. O monitor mantém uma série por serviço/dia, evita timestamps duplicados em reruns e limita o tamanho de cada comentário. O título da issue de métricas é compartilhado pelo gravador e pelo builder da Status Page para impedir divergência entre escrita e leitura.
- Janelas de manutenção suprimem a abertura de novos incidentes para os serviços abrangidos. Incidentes já abertos continuam sendo atualizados e fechados normalmente quando houver recuperação.

Nos workflows, o monitor usa o token efêmero `github.token` com `Issues: write`; a Status Page usa `Issues: read`; e o workflow manual de lockfile recebe `Contents: write` somente no job de sincronização. Não é necessário configurar `CM_GITHUB_TOKEN` nem `WS_MONITOR_HISTORY_AUTHOR` nas Actions Variables/Secrets: a identidade confiável dos workflows é `github-actions[bot]`. Em execução local, defina `GITHUB_TOKEN` com acesso de leitura/escrita a Issues e `WS_MONITOR_HISTORY_AUTHOR` com o login proprietário desse token. Nenhuma URL de relay ou credencial é incluída nas issues.

## Status Page pública

A página estática fica em `status-page/` e é publicada pelo workflow `.github/workflows/status-page.yml` no GitHub Pages. Não há branch `gh-pages`, framework pesado, servidor Render ou banco de dados externo.

**Endereço esperado:** https://websocket.centralmacatuba.qzz.io/

O arquivo `status-page/CNAME` já declara `websocket.centralmacatuba.qzz.io`. Depois da integração, configure no DNS o CNAME `websocket` apontando para `centralmacatuba.github.io` e confirme o domínio em **Settings → Pages**; habilite **Enforce HTTPS** quando o certificado estiver disponível.

A publicação é acionada por um workflow reutilizável chamado ao final do monitoramento, inclusive quando uma probe falha, quando os arquivos da página mudam na branch `principal`, ou manualmente. O workflow reutilizável consulta o código confiável da branch `principal` e não consome artefatos produzidos por execuções de pull requests. O builder lê as issues/comentários públicos do próprio repositório, gera JSON estático e distintivos SVG e publica tudo pelo fluxo oficial de artefatos do GitHub Pages.

### Métricas de uptime e latência

- **24 horas, 7 dias e 30 dias:** percentual calculado como verificações bem-sucedidas ÷ verificações executadas × 100.
- **Sem dados:** se não houver amostras no período, o valor é exibido como “Coletando dados”, nunca como 100%.
- **Amostras reais:** somente probes executados entram no cálculo. Serviços em intervalos diferentes não recebem verificações artificiais nos minutos em que não estavam programados.
- **Manutenções:** por padrão, verificações dentro de uma janela de manutenção são excluídas do cálculo de uptime. Use `"excludeFromUptime": false` para manter essas verificações no denominador.
- **Latência:** mede a duração do probe de protocolo bem-sucedido, sem somar o tempo de retries; a página mostra histórico das últimas 24 horas, média e P95. Verificações que falham contam no uptime, mas não são tratadas como medições de latência.
- **Dados antigos:** se a última amostra ultrapassar três intervalos esperados (com mínimo de 15 minutos), o serviço aparece como “Sem dados recentes”, em vez de continuar sendo exibido como operacional.
- **Retenção visual:** os gráficos e agregações da página usam as amostras dos últimos 30 dias. Os comentários históricos permanecem na issue de métricas.

A disponibilidade apresentada é uma **taxa observada por verificações**, não uma medição contínua de cada segundo. Um intervalo entre checks sem amostra não é automaticamente classificado como uptime ou downtime.

### Status e desempenho degradado

Cada serviço pode estar em um destes estados:

- **Operacional:** último probe recente concluído com sucesso e latência dentro do limite.
- **Desempenho degradado:** probe de protocolo concluiu com sucesso, mas a latência ultrapassou o limite configurado.
- **Indisponível:** o último probe falhou e a sequência atingiu o número configurado de falhas consecutivas para confirmação de indisponibilidade.
- **Em manutenção:** existe uma janela de manutenção ativa para o serviço ou para todos.
- **Sem dados recentes:** não há amostra ou a última amostra está obsoleta.

Os limites iniciais ficam em `status-page/config.json`, na propriedade `degradedLatencyMs` de cada serviço. Ajuste os limites conforme o comportamento real dos relays; eles são critérios de apresentação, não falhas de protocolo.

### Manutenções programadas

Edite `status-page/maintenance.json` na branch `principal`:

```json
{
  "maintenances": [
    {
      "id": "maintenance-2026-01",
      "service": "all",
      "title": "Manutenção de infraestrutura",
      "description": "Atualização planejada dos serviços.",
      "startsAt": "2026-12-01T02:00:00.000Z",
      "endsAt": "2026-12-01T03:00:00.000Z",
      "status": "scheduled",
      "excludeFromUptime": true
    }
  ]
}
```

Use `service: "all"` para todos os serviços ou um ID específico: `mcraft-p2p`, `eaglercraft-relay`, `mcraft-p2p-peerjs`, `eaglercraft-wisp`, `minecraft-paper`, `eaglerxpaper`, `mcraft-websocket-proxy-paper` ou `mwc-proxy`. Os horários são ISO 8601 em UTC. A manutenção é exibida enquanto não tiver terminado; durante a janela, falhas previstas não abrem novos incidentes. Os probes continuam executando e registrando amostras para diagnóstico.

### Distintivos

O workflow gera SVGs atualizados para o status geral e para cada serviço:

- `/badges/overall.svg`
- `/badges/mcraft-p2p.svg`
- `/badges/eaglercraft-relay.svg`
- `/badges/mcraft-p2p-peerjs.svg`
- `/badges/eaglercraft-wisp.svg`
- `/badges/minecraft-paper.svg`
- `/badges/eaglerxpaper.svg`
- `/badges/mcraft-websocket-proxy-paper.svg`
- `/badges/mwc-proxy.svg`

A página mostra os distintivos e o snippet Markdown correspondente para inclusão em READMEs e documentações.

### Ativação do GitHub Pages

Depois que as alterações forem integradas à branch `principal`:

1. Abra **Settings → Pages** no repositório.
2. Em **Build and deployment → Source**, selecione **GitHub Actions**.
3. Execute manualmente o workflow **Publish Status Page** ou aguarde a próxima verificação do monitor.
4. O endereço publicado aparecerá no ambiente `github-pages` e no resultado do workflow.

O deploy exige as permissões `pages: write` e `id-token: write`, concedidas somente ao job de publicação. O job que consulta os incidentes usa apenas `issues: read`.

## Execução automática e Render Free

O workflow roda a cada cinco minutos (menor cadência suportada pelo agendador do GitHub Actions); o processo só abre conexões quando o intervalo de cada serviço vence. O padrão permanece cinco minutos. Cada ciclo usa até oito tentativas, com dez segundos entre tentativas. O EaglerCraft Relay usa perfil mais conservador de até três tentativas, com vinte segundos entre elas, para reduzir pressão sobre limites de ping por IP; o MWC Proxy também é limitado a três tentativas, porque cada tentativa cria um túnel novo e a API de conexão não expõe liberação de túnel — o servidor MWC precisa expirar túneis não anexados ou desconectados. Isso pode acordar serviços no Render Free e manter atividade, consumindo horas de instância; não remove limites do plano gratuito. O agendamento do GitHub é best-effort.

## Execução local

Requisitos: Node.js 22+ e pnpm 12.12.1. Para execução local, copie `.env.example` para `.env`, preencha os endpoints necessários e mantenha o arquivo fora do Git. Os toggles vazios herdam a ativação pela presença da URL.

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
node --env-file=.env src/monitor.js
```

O Node.js 22 carrega as variáveis do `.env` pelo parâmetro `--env-file`. Em uma execução local, todos os serviços habilitados são executados imediatamente. O histórico no GitHub só é sincronizado quando `GITHUB_TOKEN` e `GITHUB_REPOSITORY` estão definidos. Nos workflows, `GITHUB_TOKEN` é o token efêmero `github.token`, limitado às permissões de Issues necessárias. O autor confiável é `github-actions[bot]`; nenhum PAT de longa duração é exposto aos jobs de monitoramento ou publicação. Em execução local com token pessoal, defina `WS_MONITOR_HISTORY_AUTHOR` com o login GitHub proprietário do token.

## Segurança

- Nenhuma URL ou credencial é escrita nos logs.
- Os payloads de teste são pequenos, aleatórios e efêmeros.
- As salas e peers Trystero/PeerJS são encerrados após o teste. O appId do Trystero é exclusivo do monitor para impedir que o teste encontre salas reais.
- EaglerSPRelay recebe somente um pacote ping oficial e não cria mundos.
- Wisp negocia versão sem abrir streams para destinos externos.
- O workflow de monitoramento e a geração da Status Page usam o token efêmero `github.token`, com permissões de Issues estritamente limitadas; a sincronização manual do lockfile recebe `contents: write` somente no job que atualiza a branch. O checkout usa `persist-credentials: false`.
- O teste de transporte WebSocket genérico continua disponível em `src/check-websocket.js`, mas os oito probes usam clientes ou mensagens de protocolo próprios.

## CI e cobertura

O workflow de CI roda `pnpm check` (sintaxe de todos os módulos e testes), a suíte de testes e o teste de integração PeerJS com PeerServer local, publicando a cobertura no Coveralls. Não há lint/format configurados além da checagem de sintaxe.

## Licença

Este projeto é distribuído sob a licença [MIT](LICENSE). A licença do projeto não substitui nem altera as licenças das dependências de terceiros; consulte os metadados de cada pacote e seus avisos aplicáveis.

## Política de segurança

Consulte [SECURITY.md](SECURITY.md) para saber como reportar vulnerabilidades de forma privada.


### Sincronização manual do lockfile

O workflow Sync pnpm lockfile é acionado somente por execução manual (workflow_dispatch). Após alterar dependências no package.json, execute-o na branch de trabalho e revise o diff de `pnpm-lock.yaml` antes de continuar; ele não dispara automaticamente em cada push.


### Isolamento de processos das probes

As probes PeerJS e Trystero executam os clientes de protocolo em processos filhos descartáveis. Isso garante que respostas tardias de registro, sockets e timers de reconexão não mantenham o processo principal ativo após timeout ou conclusão da verificação. No Trystero, tanto o iniciador quanto o respondedor são isolados; no PeerJS, o processo da tentativa inteira é encerrado ao terminar o round-trip ou exceder o prazo.


## Notificações externas

As notificações são enviadas somente quando um incidente é confirmado ou recuperado. As transições são persistidas antes da entrega em uma **outbox durável** (comentários marcados na issue de métricas): destinos que falham permanecem pendentes e são tentados novamente nos ciclos seguintes, sem reenviar para destinos já entregues. Os destinos suportados são **Discord, Telegram e webhook personalizado**; não há integrações com e-mail, Slack ou outros serviços.

| Destino | Actions Variable | Actions Secret |
|---|---|---|
| Discord | `WS_NOTIFY_DISCORD_ENABLED` | `WS_NOTIFY_DISCORD_WEBHOOK_URL` |
| Telegram | `WS_NOTIFY_TELEGRAM_ENABLED`, `WS_NOTIFY_TELEGRAM_CHAT_ID` | `WS_NOTIFY_TELEGRAM_BOT_TOKEN` |
| Webhook personalizado | `WS_NOTIFY_WEBHOOK_ENABLED` | `WS_NOTIFY_WEBHOOK_URL`, opcionalmente `WS_NOTIFY_WEBHOOK_SECRET` |

Os três toggles aceitam `true` ou `false` e, por padrão, ficam desativados. Mesmo com o toggle ativado, a integração precisa ter suas credenciais completas. Cada destino é chamado independentemente: uma falha no Discord, por exemplo, não impede Telegram ou webhook. O tempo limite padrão é de 8 segundos e pode ser ajustado por `WS_NOTIFY_TIMEOUT_MS` (máximo de 15 segundos).

O webhook personalizado recebe um POST JSON com o schema `centralmacatuba.websocket-monitor.v1`, evento `incident.opened` ou `incident.recovered`, serviço, horário UTC, tentativas, categoria de falha e link da issue. Quando `WS_NOTIFY_WEBHOOK_SECRET` é definido, a requisição inclui `X-CM-Webhook-Signature: sha256=<hex>`, HMAC-SHA256 calculado sobre o corpo JSON exato. O endpoint precisa usar HTTPS; HTTP é aceito somente para localhost em testes. O monitor não envia URLs dos relays, tokens ou payloads de protocolo.

### Confirmação de incidentes e responsáveis

Por padrão, são necessárias **duas verificações consecutivas com falha** antes de abrir um incidente e disparar notificações. Uma recuperação é registrada assim que uma verificação posterior passa. Configure `WS_INCIDENT_CONFIRMATION_FAILURES` entre 1 e 10 para alterar o limite. A confirmação consulta as amostras reais já persistidas no histórico; não inventa verificações nem adiciona atrasos artificiais. A Status Page aplica o mesmo limite ao estado atual: uma falha isolada aparece como “Falha pendente de confirmação”; somente o número configurado de falhas consecutivas publica “Indisponível”. Cada falha real continua entrando nas métricas de uptime observadas.

Os responsáveis podem ser definidos por serviço com a variável `WS_MONITOR_ASSIGNEES_JSON`, cujo valor é um objeto JSON com IDs de serviço e arrays de logins GitHub. Exemplo:

```json
{
  "mcraft-p2p": ["usuario"],
  "eaglercraft-relay": [],
  "mcraft-p2p-peerjs": [],
  "eaglercraft-wisp": []
}
```

Os arrays são opcionais, logins inválidos são ignorados e cada issue aceita no máximo dez responsáveis. O valor padrão é `{}`; nenhum usuário é atribuído automaticamente sem configuração explícita.

### Diagnóstico das falhas

As verificações registram categorias estáveis, sem imprimir mensagens brutas de exceções ou dados de conexão: `connection_timeout`, `connection_refused`, `dns_resolution_failed`, `negotiation_timeout`, `protocol_timeout`, `protocol_version_mismatch`, `message_parse_error`, `connection_closed`, `websocket_error` ou `probe_failed`. A categoria da última tentativa é adicionada à amostra histórica e ao corpo do incidente.

## Status Page como PWA

A Status Page inclui manifest, ícone vetorial, botão de instalação quando o navegador oferece suporte, service worker e fallback offline. O service worker armazena apenas o shell estático; **status.json, history.json, incidents.json e maintenance.json nunca são servidos do cache**, evitando apresentar dados antigos como atuais. Sem conexão, a página informa que os dados de disponibilidade precisam ser atualizados online.

A instalação depende de HTTPS e dos critérios do navegador. No domínio customizado, mantenha o HTTPS habilitado no GitHub Pages.

## Escopo de verificações regionais

O monitor continua executando as probes reais de protocolo a partir do runner do GitHub Actions. Uma futura verificação distribuída pode complementar isso com testes de DNS/TCP/latência a partir de outras regiões, mas esses resultados devem aparecer como diagnóstico de conectividade separado: não serão contabilizados como uptime de protocolo nem substituirão as probes Trystero, PeerJS, EaglerSPRelay ou Wisp.


## Minecraft Java, EaglerXPaper e túneis WebSocket

Quatro probes Minecraft independentes complementam Trystero, EaglerSPRelay, PeerJS e Wisp:

- **Paper 1.21.x:** Java Server List Ping (handshake, Status Request/Response e Ping/Pong correspondente) por TCP. Não autentica, não entra no servidor e não ocupa slot. Configure `MINECRAFT_PAPER_HOST`, `MINECRAFT_PAPER_PORT` e `MINECRAFT_PAPER_PROTOCOL_VERSION`; `MINECRAFT_PAPER_EXPECTED_VERSION` é opcional para validar a versão anunciada. O padrão de protocolo `767` corresponde ao Java 1.21/1.21.1; ajuste para a versão efetiva do servidor.
- **EaglerXPaper:** consulta somente o MOTD com `accept:motd.noicon` e valida a resposta JSON. Configure `EAGLERXPAPER_WS_URL`; a opção MOTD do EaglerXPaper precisa estar habilitada no servidor.
- **WebSocket Proxy Paper:** abre o WebSocket do plugin `zardoy/websocket-proxy-paper-plugin` e executa um SLP real através do túnel binário até o Paper. Configure `MCRAFT_WEBSOCKET_PROXY_PAPER_WS_URL`, `MCRAFT_WEBSOCKET_PROXY_PAPER_TARGET_HOST` e `MCRAFT_WEBSOCKET_PROXY_PAPER_TARGET_PORT` com o destino efetivo configurado no plugin.
- **MWC Proxy:** consulta `GET /api/vm/net/connect`, cria um túnel com `POST /api/vm/net/connect` para um destino fixo e executa o mesmo SLP pelo `/socket?token=...`. Configure `MWC_PROXY_BASE_URL` (obrigatoriamente `https://`/`wss://` fora de loopback, pois o token do túnel trafega nela), `MWC_PROXY_TARGET_HOST`, `MWC_PROXY_TARGET_PORT` e, se necessário, `MWC_PROXY_URL_ROOT`. A allowlist `options.to` do MWC precisa permitir exatamente esse destino. As respostas JSON da API são lidas com limite de 64 KiB antes do parse.

As novas sondas são opt-in: deixe o toggle vazio para ativar pela presença da configuração, ou use `true`/`false` explicitamente. Os intervalos individuais herdam `WS_MONITOR_INTERVAL_MINUTES` e respeitam a cadência mínima de cinco minutos do GitHub Actions.

O SLP e a consulta MOTD são operações de leitura. Nenhuma das quatro sondas realiza login Minecraft, cria jogador, envia tráfego de jogo ou registra nomes/UUIDs da lista de jogadores. Para o Paper, mantenha `enable-status=true` em `server.properties`: se o SLP não responder, o resultado significa que o status não pôde ser verificado (por exemplo, status desabilitado ou rede indisponível), não uma prova isolada de que o processo Java parou. A resposta SLP é reduzida a versão, protocolo, contagem online/máxima e latência; os dados de amostra de jogadores não são persistidos nem enviados ao histórico.
