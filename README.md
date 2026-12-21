# Appetito Desktop

Casca desktop do Appetito. O aplicativo abre o painel web do restaurante em uma
janela Electron segura; o login e todas as chamadas ao núcleo acontecem dentro
do próprio painel, como no navegador. O desktop não conecta no Supabase, não
guarda credenciais e não chama APIs de pagamento, fiscal ou iFood.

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
- O preload expõe somente `getAppVersion()` e `retryConnection()`, tipados em
  `src/types/appetito-desktop.d.ts`.
- A janela só navega dentro da origem do painel configurado. Links para outra
  origem são abertos no navegador do sistema apenas quando usam `http` ou
  `https`; `window.open` segue a mesma regra e não cria janelas Electron.
- Câmera, microfone, geolocalização, notificações e demais permissões do
  navegador são negadas por padrão.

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
| `npm run dist` | Gera instaladores da plataforma atual. |
| `npm run dist:win` / `dist:linux` / `dist:mac` | Gera o instalador de uma plataforma (exige o sistema correspondente ou o CI). |
| `npm run test` | Executa testes unitários e E2E. |
| `npm run test:unit` | Testes de configuração e estado da janela. |
| `npm run test:e2e` | Testes com Electron + Playwright. |
| `npm run audit` | Executa `npm audit`. |

## Instaladores (OC-14) e assinatura

`electron-builder.yml` define `appId`, nome do produto e alvos Windows
(NSIS x64), Linux (AppImage e deb x64) e macOS (dmg x64/arm64).

O workflow `.github/workflows/instaladores.yml` (GitHub Actions) gera os
três instaladores do mesmo código, um job por sistema
(`windows-latest`, `ubuntu-latest`, `macos-latest`), com Node fixado,
`npm ci`, lint (quando existir) e testes unitários antes de empacotar.
O E2E do Electron não roda no CI (exige interface gráfica); o workflow
registra esse pulo como aviso no log, e o E2E continua obrigatório
localmente antes do merge.

Como disparar e baixar:

1. Push na branch `feat/instaladores-ci-v2` dispara o workflow; também dá
   para disparar manualmente em **Actions → Instaladores → Run workflow**
   (`workflow_dispatch`).
2. Ao final, baixe os artefatos da execução: `appetito-desktop-win-v<versão>`
   (`.exe`), `appetito-desktop-linux-v<versão>` (`.AppImage` e `.deb`) e
   `appetito-desktop-mac-v<versão>` (`.dmg`), cada instalador acompanhado do
   seu arquivo `.sha256`. Se algum instalador não for gerado, o job falha.

Conferir o checksum antes de instalar (o hash calculado precisa ser igual
ao do arquivo `.sha256`):

```powershell
# Windows PowerShell
Get-FileHash .\Appetito-<versão>-win-x64.exe -Algorithm SHA256
Get-Content .\Appetito-<versão>-win-x64.exe.sha256
```

```bash
# Linux / macOS
sha256sum -c Appetito-<versão>-linux-x64.AppImage.sha256
shasum -a 256 -c Appetito-<versão>-mac-arm64.dmg.sha256
```

**Assinatura condicional (OC-15):** nenhum certificado, senha ou chave fica
no repositório; sem os secrets cadastrados, os instaladores saem **não
assinados** (ver seção de assinatura abaixo). Na primeira instalação o Windows mostra o alerta do SmartScreen e
o macOS bloqueia pelo Gatekeeper; isso é esperado até haver assinatura e
reputação. Depois de instalar, configure a URL do painel na primeira
execução pelo `config.json` descrito em "Configuração local em produção"
acima — sem configuração válida o app mostra a tela de configuração com o
caminho exato do arquivo.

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

## Assinatura de código (OC-15) e instalação guiada

O pipeline de instaladores assina **condicionalmente**: se os secrets de
assinatura existirem no GitHub, o instalador sai assinado (e notarizado no
Mac); se não existirem, sai **não assinado com aviso no log**, sem falhar o
build. Configuração parcial (ex.: certificado sem senha) **falha** o job
com diagnóstico, para nunca sair um instalador "quase assinado" em silêncio.
Nenhum certificado, senha ou chave fica neste repositório — só os nomes dos
secrets abaixo. A decisão de compra é do André; nada foi comprado nesta
tarefa. (Azure Artifact Signing não atende organizações no Brasil, por isso
a rota Windows é certificado OV com chave em HSM em nuvem ou `.p12`.)

### Secrets que faltam cadastrar (só os nomes)

| Sistema | Secret | O que é |
|---|---|---|
| macOS | `MAC_CSC_LINK` | Certificado Developer ID Application (`.p12`) em base64 |
| macOS | `MAC_CSC_KEY_PASSWORD` | Senha do `.p12` |
| macOS | `APPLE_API_KEY_P8_BASE64` | Chave de API do App Store Connect (`.p8`) em base64, para notarizar |
| macOS | `APPLE_API_KEY_ID` | ID da chave de API |
| macOS | `APPLE_API_ISSUER` | Issuer ID da conta Apple Developer |
| Windows | `WIN_SIGN_COMMAND` | Comando de assinatura via HSM em nuvem com `{file}` no lugar do arquivo (rota preferida p/ OV; ver `scripts/assinatura-windows.js`) |
| Windows | `WIN_CSC_LINK` | Alternativa ao HSM: certificado OV (`.p12`) em base64 |
| Windows | `WIN_CSC_KEY_PASSWORD` | Senha do `.p12` Windows |
| Linux | — | Sem assinatura; vale o checksum SHA-256 |

No Mac a assinatura usa hardened runtime + entitlements
(`build/entitlements.mac.plist`) e a notarização usa a chave de API (sem
senha de Apple ID). Mesmo assinado, instalador novo mostra aviso do
SmartScreen no Windows até ganhar reputação de downloads — assinatura não
promete o fim imediato do alerta.

### Instalação enquanto não houver assinatura (restaurante)

Confira primeiro o checksum SHA-256 do instalador (seção de instaladores
acima). Depois:

**Windows (SmartScreen):**

1. Abra o instalador `.exe`.
2. Na tela azul "O Windows protegeu o seu PC", clique em **Mais informações**.
3. Clique em **Executar assim mesmo** e siga o instalador.

**macOS (Gatekeeper):**

1. Abra o `.dmg` e arraste o aplicativo para **Aplicativos**.
2. Na primeira abertura, se o macOS bloquear, abra **Ajustes do Sistema →
   Privacidade e Segurança**.
3. Na seção de segurança, clique em **Abrir mesmo assim** ao lado do aviso
   do aplicativo e confirme.

**Linux:** AppImage precisa de permissão de execução
(`chmod +x <arquivo>.AppImage`); o `.deb` instala com
`sudo apt install ./<arquivo>.deb`.
