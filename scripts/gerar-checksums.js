// Gera um arquivo .sha256 para cada instalador em dist/ (OC-14).
// Uso: node scripts/gerar-checksums.js [pasta]  (padrao: dist)
// Falha (exit 1) se nenhum instalador for encontrado: instalador ausente
// nunca passa em silencio no CI.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = process.argv[2] || 'dist';
const extensoes = ['.exe', '.appimage', '.deb', '.dmg'];

if (!fs.existsSync(dir)) {
  console.error(`Pasta de artefatos nao encontrada: ${dir}`);
  process.exit(1);
}

const instaladores = fs.readdirSync(dir)
  .filter((nome) => extensoes.includes(path.extname(nome).toLowerCase()))
  .sort();

if (instaladores.length === 0) {
  console.error(`Nenhum instalador (.exe/.AppImage/.deb/.dmg) em ${dir}; build falhou.`);
  process.exit(1);
}

for (const nome of instaladores) {
  const conteudo = fs.readFileSync(path.join(dir, nome));
  const hash = crypto.createHash('sha256').update(conteudo).digest('hex');
  // Formato compativel com sha256sum -c / Get-FileHash: "<hash>  <arquivo>"
  fs.writeFileSync(path.join(dir, `${nome}.sha256`), `${hash}  ${nome}\n`);
  console.log(`SHA-256 ${nome}: ${hash}`);
}
