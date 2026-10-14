// Parse `hashcat --hash-info` (stdin) into a compact modes.json array.
let txt = '';
process.stdin.on('data', c => txt += c).on('end', () => {
  const blocks = txt.split(/^Hash mode #/m).slice(1);
  const modes = [];
  for (const b of blocks) {
    const m = b.match(/^(\d+)/);
    const name = (b.match(/Name\.+:\s*(.*)/) || [])[1];
    const cat  = (b.match(/Category\.+:\s*(.*)/) || [])[1] || '';
    const ex   = (b.match(/Example\.Hash\.+:\s*(.*)/) || [])[1] || '';
    const dep  = /Deprecated\.+:\s*Yes/.test(b);
    if (m && name) modes.push({
      m: m[1], name: name.trim(), category: cat.trim(),
      example: ex.trim(), deprecated: dep,
    });
  }
  modes.sort((a, b) => parseInt(a.m) - parseInt(b.m));
  process.stdout.write(JSON.stringify(modes));
});
