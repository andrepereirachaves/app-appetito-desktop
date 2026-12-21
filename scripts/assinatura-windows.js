// OC-15: gancho de assinatura Windows para certificado OV com chave em
// HSM em nuvem (ex.: DigiCert KeyLocker, Azure Key Vault via signtool com
// dlib). O electron-builder chama esta funcao para cada arquivo a assinar
// quando o workflow passa -c.win.sign=scripts/assinatura-windows.js, o que
// so acontece se o secret WIN_SIGN_COMMAND existir.
//
// WIN_SIGN_COMMAND e um modelo de comando com {file} no lugar do caminho
// do arquivo, ex.:
//   signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256
//     /dlib Azure.CodeSigning.Dlib.dll /dmdf metadata.json {file}
// Credenciais do HSM entram por variaveis de ambiente do proprio provedor,
// cadastradas como secrets do GitHub e referenciadas no comando; nenhum
// valor fica neste repositorio. O comando precisa assinar com SHA-256 e
// carimbo de tempo (timestamp), senao a assinatura expira com o certificado.
const { execSync } = require('child_process');

module.exports = async function assinarWindows(configuration) {
  const modelo = process.env.WIN_SIGN_COMMAND;
  if (!modelo || modelo.trim() === '') {
    throw new Error('WIN_SIGN_COMMAND ausente: gancho de assinatura Windows chamado sem comando configurado.');
  }
  const arquivo = configuration.path;
  const comando = modelo.split('{file}').join(`"${arquivo}"`);
  console.log(`Assinando (HSM): ${arquivo}`);
  execSync(comando, { stdio: 'inherit', shell: true });
};
