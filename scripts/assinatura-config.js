// OC-15: decide, a partir dos secrets presentes no ambiente, se o build
// assina/notariza ou sai nao assinado com aviso. Funcao pura e testavel:
// nao le arquivos, nao imprime segredos e nao chama rede.
//
// Regras:
// - NENHUM secret da plataforma: build nao assinado, aviso claro, sem erro.
// - Secrets PARCIAIS (ex.: certificado sem senha): erro explicito, para nao
//   gerar instalador "quase assinado" em silencio.
// - Mac: MAC_CSC_LINK + MAC_CSC_KEY_PASSWORD assinam (Developer ID,
//   hardened runtime). APPLE_API_KEY_P8_BASE64 + APPLE_API_KEY_ID +
//   APPLE_API_ISSUER (chave de API do App Store Connect) notarizam.
// - Windows: WIN_SIGN_COMMAND (gancho para HSM em nuvem, ver
//   scripts/assinatura-windows.js) OU WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD
//   (certificado .p12). Os dois juntos = erro de configuracao.
// - Linux: sem assinatura; vale o checksum SHA-256 da OC-14.
function presente(env, nome) {
  return typeof env[nome] === 'string' && env[nome].trim() !== '';
}

function resolverAssinatura(env) {
  const plataforma = env.PLATAFORMA;
  const resultado = {
    plataforma,
    assinar: false,
    notarizar: false,
    builderArgs: [],
    envBuilder: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
    avisos: [],
    erros: [],
  };

  if (!['win', 'mac', 'linux'].includes(plataforma)) {
    resultado.erros.push(`PLATAFORMA invalida: "${plataforma}" (esperado win, mac ou linux).`);
    return resultado;
  }

  if (plataforma === 'linux') {
    resultado.avisos.push('Linux sem assinatura de codigo (esperado): confira o checksum SHA-256 do artefato.');
    return resultado;
  }

  if (plataforma === 'mac') {
    const temCert = presente(env, 'MAC_CSC_LINK');
    const temSenha = presente(env, 'MAC_CSC_KEY_PASSWORD');
    const api = ['APPLE_API_KEY_P8_BASE64', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
    const apiPresentes = api.filter((n) => presente(env, n));

    if (temCert !== temSenha) {
      resultado.erros.push('Assinatura Mac parcial: cadastre MAC_CSC_LINK e MAC_CSC_KEY_PASSWORD juntos, ou nenhum dos dois.');
      return resultado;
    }
    if (apiPresentes.length > 0 && apiPresentes.length < api.length) {
      resultado.erros.push(`Notarizacao Mac parcial: faltam ${api.filter((n) => !presente(env, n)).join(', ')}.`);
      return resultado;
    }
    if (!temCert && apiPresentes.length === api.length) {
      resultado.erros.push('Secrets de notarizacao presentes sem certificado Developer ID (MAC_CSC_LINK/MAC_CSC_KEY_PASSWORD): nao ha o que notarizar.');
      return resultado;
    }
    if (!temCert) {
      resultado.avisos.push('Build Mac NAO assinado e NAO notarizado (secrets ausentes): o Gatekeeper vai bloquear a primeira abertura.');
      return resultado;
    }

    resultado.assinar = true;
    resultado.envBuilder.CSC_IDENTITY_AUTO_DISCOVERY = 'true';
    resultado.envBuilder.CSC_LINK = env.MAC_CSC_LINK;
    resultado.envBuilder.CSC_KEY_PASSWORD = env.MAC_CSC_KEY_PASSWORD;
    resultado.builderArgs.push(
      '-c.mac.hardenedRuntime=true',
      '-c.mac.gatekeeperAssess=false',
      '-c.mac.entitlements=build/entitlements.mac.plist',
      '-c.mac.entitlementsInherit=build/entitlements.mac.plist',
    );
    if (apiPresentes.length === api.length) {
      resultado.notarizar = true;
      resultado.builderArgs.push('-c.mac.notarize=true');
    } else {
      resultado.avisos.push('Build Mac assinado SEM notarizacao (secrets APPLE_API_* ausentes): o Gatekeeper ainda pode alertar.');
    }
    return resultado;
  }

  // win
  const temComando = presente(env, 'WIN_SIGN_COMMAND');
  const temCert = presente(env, 'WIN_CSC_LINK');
  const temSenha = presente(env, 'WIN_CSC_KEY_PASSWORD');

  if (temComando && (temCert || temSenha)) {
    resultado.erros.push('Assinatura Windows ambigua: use WIN_SIGN_COMMAND (HSM em nuvem) OU WIN_CSC_LINK/WIN_CSC_KEY_PASSWORD (.p12), nao os dois.');
    return resultado;
  }
  if (temCert !== temSenha) {
    resultado.erros.push('Assinatura Windows parcial: cadastre WIN_CSC_LINK e WIN_CSC_KEY_PASSWORD juntos, ou nenhum dos dois.');
    return resultado;
  }
  if (!temComando && !temCert) {
    resultado.avisos.push('Build Windows NAO assinado (secrets ausentes): o SmartScreen vai alertar na instalacao.');
    return resultado;
  }

  resultado.assinar = true;
  resultado.envBuilder.CSC_IDENTITY_AUTO_DISCOVERY = 'true';
  if (temComando) {
    resultado.builderArgs.push('-c.win.sign=scripts/assinatura-windows.js');
  } else {
    resultado.envBuilder.CSC_LINK = env.WIN_CSC_LINK;
    resultado.envBuilder.CSC_KEY_PASSWORD = env.WIN_CSC_KEY_PASSWORD;
  }
  resultado.avisos.push('Mesmo assinado, instalador novo mostra aviso do SmartScreen ate ganhar reputacao de downloads.');
  return resultado;
}

module.exports = { resolverAssinatura };
