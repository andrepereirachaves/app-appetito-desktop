// OC-15: passo do GitHub Actions que aplica resolverAssinatura().
// Le os secrets do ambiente (nunca imprime valores), escreve variaveis em
// GITHUB_ENV e saidas em GITHUB_OUTPUT para o passo do electron-builder.
// Sem secrets: build nao assinado com aviso, exit 0. Parcial: exit 1.
const fs = require('fs');
const path = require('path');
const { resolverAssinatura } = require('./assinatura-config');

const env = process.env;
const r = resolverAssinatura(env);

for (const aviso of r.avisos) console.log(`::warning::${aviso}`);
if (r.erros.length > 0) {
  for (const erro of r.erros) console.error(`::error::${erro}`);
  process.exit(1);
}

// Chave de API do App Store Connect: o electron-builder espera o CAMINHO
// do arquivo .p8 em APPLE_API_KEY; o secret guarda o conteudo em base64.
if (r.notarizar) {
  const dir = path.join(env.RUNNER_TEMP || '.', 'appetito-assinatura');
  fs.mkdirSync(dir, { recursive: true });
  const arquivo = path.join(dir, 'AuthKey.p8');
  fs.writeFileSync(arquivo, Buffer.from(env.APPLE_API_KEY_P8_BASE64, 'base64'), { mode: 0o600 });
  r.envBuilder.APPLE_API_KEY = arquivo;
  r.envBuilder.APPLE_API_KEY_ID = env.APPLE_API_KEY_ID;
  r.envBuilder.APPLE_API_ISSUER = env.APPLE_API_ISSUER;
}

console.log(`Assinatura (${r.plataforma}): assinar=${r.assinar} notarizar=${r.notarizar}`);

if (env.GITHUB_ENV) {
  const linhas = Object.entries(r.envBuilder).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(env.GITHUB_ENV, linhas.join('\n') + '\n');
}
if (env.GITHUB_OUTPUT) {
  fs.appendFileSync(env.GITHUB_OUTPUT,
    `assinar=${r.assinar}\nnotarizar=${r.notarizar}\nbuilder_args=${r.builderArgs.join(' ')}\n`);
}
