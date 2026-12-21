# Appetito Desktop

Casca desktop do Appetito. O aplicativo abre o painel web do restaurante em uma
janela Electron segura; o login e todas as chamadas ao núcleo acontecem dentro
do próprio painel, como no navegador. O desktop não conecta no Supabase e não
chama APIs de pagamento ou fiscal. Desde a OC-08B, o processo principal também
roda a integração iFood distribuída local descrita abaixo, com segredos
somente no cofre do sistema operacional.

## Requisitos

- Node.js 22.12 ou superior (testado com Node 26.15).
- npm 10 ou superior.
- Windows, Linux ou macOS com interface gráfica.

## Instalação e desenvolvimento

```bash
npm install
```

A URL do painel em desenvolvimento vem da variável de ambiente
`APPETITO_PANEL_URL`. O arquivo `.env.example` serve de referência; o
aplicativo **não** carrega `.env` automaticamente. Defina a variável no
terminal antes de iniciar:

```powershell
# Windows PowerShell
$env:APPETITO_PANEL_URL="http://localhost:3000"
npm run dev
```

```bash
# Linux/macOS
APPETITO_PANEL_URL="http://localhost:3000" npm run dev
```

Também é possível usar o `config.json` local no modo de desenvolvimento quando
a variável de ambiente estiver vazia. Para o painel local, use
`http://localhost:3000` (ou outra porta do painel). HTTP só é aceito para
`localhost`, `127.0.0.1` ou `::1`; qualquer outro endereço precisa ser HTTPS.

## Configuração local em produção

O aplicativo empacotado lê somente o arquivo `config.json` dentro da pasta de
dados do usuário. A variável `APPETITO_PANEL_URL` é ignorada em produção.

| Sistema | Caminho do `config.json` |
|---|---|
| Windows | `%APPDATA%\Appetito\config.json` |
| macOS | `~/Library/Application Support/Appetito/config.json` |
| Linux | `~/.config/Appetito/config.json` |

Conteúdo:

```json
{
  "panelUrl": "https://painel.exemplo.com.br"
}
```

Regras da URL:

- Protocolo `https` é obrigatório, exceto `http` em loopback
  (`localhost`, `127.0.0.1`, `::1` ou `*.localhost`) para desenvolvimento.
- Usuário e senha embutidos na URL são recusados.
- A URL não deve apontar para o Supabase nem para APIs de pagamento/fiscal;
  ela é a origem do painel web do Appetito.

Sem configuração válida, o aplicativo mostra uma tela de configuração em
português com o caminho exato do arquivo e o motivo da recusa. Nenhuma URL é
chutada ou aberta.

## Segurança da janela

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` e
  `webviewTag: false`.
- Sem módulo `remote` e sem acesso a `fs`, `child_process`, `shell` ou
  `ipcRenderer` genérico pela página.
- O preload expõe `getAppVersion()`, `retryConnection()` e os métodos
  `ifood*` da tela local de status do iFood, tipados em
  `src/types/appetito-desktop.d.ts`. O processo principal só aceita os
  métodos `ifood*` vindos da página local `ifood-status.html`.
- A janela só navega dentro da origem do painel configurado. Links para outra
  origem são abertos no navegador do sistema apenas quando usam `http` ou
  `https`; `window.open` segue a mesma regra e não cria janelas Electron.
- Câmera, microfone, geolocalização, notificações e demais permissões do
  navegador são negadas por padrão.

## iFood distribuído local (OC-08B)

O desktop roda o modelo **distribuído** do iFood na máquina do restaurante
(o modelo centralizado continua no núcleo). Módulos em `src/main/ifood-*.js`,
compartilhados com o totem:

- **Autorização oficial**: menu **Integrações > iFood** gera o `userCode`
  para o responsável autorizar no Portal do Parceiro, recebe o
  `authorizationCode` e troca por access/refresh token, renovando antes de
  expirar. Refresh inválido pede reautorização com mensagem clara, sem
  travar o aplicativo.
- **Polling** de eventos da própria loja a cada 30 segundos com
  acknowledgment (a máquina local não tem URL pública para webhook).
  Evento repetido não duplica pedido nem ação.
- **Anti-duplicação**: por loja, só um consumidor comanda as ações do
  pedido iFood por vez, conforme o modo configurado no núcleo. Em modo
  centralizado, este aplicativo só recebe/registra/mostra e recusa
  confirmar/cancelar/pronto/despachar (conflito 409). Em modo local, comanda
  com motivo oficial de cancelamento (motivo inválido: 422), respeitando o
  estado do pedido e de forma idempotente.
- **Fila local persistente** de sincronização com o núcleo
  (`ifood-sync-queue.json` na pasta de dados): sem internet, o desktop
  continua operando, avisa que está offline na tela de status e envia
  depois, sem duplicar.
- **Segredos só no cofre do sistema** (`safeStorage` do Electron, arquivo
  `ifood-vault.json` apenas com texto cifrado): tokens do iFood, client
  secret do aplicativo distribuído e token do núcleo nunca vão para arquivo
  comum, log, painel ou núcleo. Se o cofre do sistema estiver indisponível,
  a gravação é recusada.
- **Tela de status** (menu Integrações > iFood): loja vinculada, modo,
  autorização, último evento, último erro em linguagem simples, fila
  pendente e botão de reautorizar.

Configuração (nomes, sem valores no repositório; ver `.env.example`):
`APPETITO_API_URL` (ou `apiUrl` no `config.json`), `IFOOD_MERCHANT_ID` (ou
`ifoodMerchantId`), `IFOOD_DISTRIBUTED_CLIENT_ID` e
`IFOOD_DISTRIBUTED_CLIENT_SECRET` — estas últimas, se presentes no ambiente,
são importadas para o cofre; o caminho preferido é cadastrar pela tela de
status, direto no cofre.

### Contrato que falta no núcleo (pendência externa)

Na data desta tarefa o backend **não** tem endpoint de sincronização local:
`GET /internal/ifood/status` devolve o modo, mas não o `merchant_id`, e não
há rota para receber eventos/ações do aplicativo local. O cliente local já
está implementado contra este contrato proposto, e a fila segura os itens
até ele existir (nada é enviado ao Supabase direto):

- `GET /internal/ifood/local/context` → `{ merchant_id, order_mode }`
- `POST /internal/ifood/local/events` com
  `{ event_id, event_type, merchant_id, external_order_id, event, order? }`,
  idempotente por `event_id`
- `POST /internal/ifood/local/orders/{external_order_id}/actions/{action}`
  com `{ reason_code? }`, idempotente por (restaurante, pedido, ação) e
  409 se o modo não for local

Também falta o núcleo emitir um token de acesso para o aplicativo local
(hoje o token é cadastrado manualmente na tela de status e guardado no
cofre). **Homologação do aplicativo distribuído no iFood é externa e segue
pendente**: tudo aqui foi testado com mocks, sem rede nem credencial real.

## Experiência de uso

- Instância única: abrir o aplicativo novamente foca a janela existente.
- Menu em português: **Arquivo > Sair** e **Visualizar > Recarregar/Tela
  cheia** (no macOS, **Appetito > Sair**).
- Recarregar mantém a sessão do painel, pois os cookies do painel continuam na
  mesma sessão do Electron.
- Tamanho, posição e estado maximizado são lembrados em
  `window-state.json` na pasta de dados do usuário.
- Sem internet ou com o painel fora do ar, aparece uma tela local amigável com
  botão **Tentar novamente** e reconexão automática em intervalos crescentes
  (2, 4, 8, 16, 30 e 60 segundos). O usuário nunca vê tela branca ou stack
  trace.

## Scripts

| Comando | Função |
|---|---|
| `npm run dev` | Abre o Electron em desenvolvimento. |
| `npm start` | Abre o Electron usando a configuração local. |
| `npm run build` | Gera a pasta `dist/` sem instalador (`electron-builder --dir`). |
| `npm run dist` | Gera instaladores; previsto para a OC-14. |
| `npm run test` | Executa testes unitários e E2E. |
| `npm run test:unit` | Testes de configuração e estado da janela. |
| `npm run test:e2e` | Testes com Electron + Playwright. |
| `npm run audit` | Executa `npm audit`. |

## Instaladores e assinatura

`electron-builder.yml` já define `appId`, nome do produto e alvos Windows
(NSIS x64), Linux (AppImage e deb x64) e macOS (dmg x64/arm64). Nesta tarefa
não há geração de instalador nem assinatura de código: isso fica para as
tarefas OC-14 (instaladores/CI) e OC-15 (assinatura). Nenhum certificado,
senha ou chave é armazenado no repositório.

O ícone em `assets/icon.png` é um **placeholder** 512×512 para esta etapa.
Deve ser substituído pelo ícone definitivo antes da distribuição.

## Testes e limitações

Testado no Windows 10 (build 19045) com Node 26.15, npm 11.21 e Electron 45.7:

- `npm run test:unit`: 21 testes passando.
- `npm run test:e2e`: 9 testes passando (abertura do painel, segurança,
  navegação externa, permissões, configuração inválida, reconexão, instância
  única e restauração da janela).
- `npm audit`: 13 vulnerabilidades em dependências de desenvolvimento/build
  (1 alta transitiva e 12 moderadas, majoritariamente via `electron-builder`).
  Elas não são empacotadas no aplicativo final; a decisão de atualizar as
  ferramentas de build deve ser avaliada nas tarefas de instalador/CI.

O login real contra o painel e o núcleo não é executado nos testes
automatizados porque exige backend e credenciais. Os testes E2E usam um painel
HTTP local de teste para validar a janela, a sessão e o fluxo de reconexão.
Também não há teste de atualização automática nem de assinatura de código nesta
tarefa.
