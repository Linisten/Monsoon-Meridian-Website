const express = require('express');
const cors = require('cors');
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const PORT = 6789;

// Support Private Network Access (PNA) for requests from HTTPS sites (e.g. Vercel) to localhost
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(cors());
app.use(express.json({ limit: '200mb' }));
app.use(express.urlencoded({ limit: '200mb', extended: true, parameterLimit: 200000 }));

// ── ESC/POS helpers ────────────────────────────────────────────────────────
const b   = (...bytes) => Buffer.from(bytes);
const str = (txt) => Buffer.from(txt, 'latin1');
const lf  = () => b(0x0A);

const W = 48; // chars wide at 80mm, Font A (576 dots / 12 dots per char)

const padL = (s, n) => { s = String(s); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); };
const padR = (s, n) => { s = String(s); return s.length >= n ? s.slice(-n)  : ' '.repeat(n - s.length) + s; };

// ── Receipt builder ────────────────────────────────────────────────────────
function buildReceipt(data, settings = {}) {
  const part1 = [];  // before logo
  const part2 = [];  // after logo, before QR
  const post  = [];  // after QR
  const add1 = (...bs) => bs.forEach(x => part1.push(x));
  const add2 = (...bs) => bs.forEach(x => part2.push(x));
  const addP = (...bs) => bs.forEach(x => post.push(x));

  // PART 1: just init + center (logo goes here)
  add1(
    b(0x1B, 0x40),              // INIT
    b(0x1B, 0x74, 0x00),        // ESC t 0: Code Page 437 (USA, Standard Europe)
    b(0x1B, 0x4D, 0x00),        // ESC M 0: Explicitly select standard Font A (12x24)
    b(0x1B, 0x61, 0x01)         // Center align for logo
  );

  // Helper for dotted horizontal line (for all dividers above)
  const dottedLine = () => str('-'.repeat(W) + '\n');

  // PART 2: all receipt text
  const addr = settings.address || 'Monsoon Meridian, Kottapuram P O Vizhinjam';
  const tel  = settings.phone   || '+918089867482';

  add2(
    b(0x1B, 0x45, 0x01), str(addr + '\n'), b(0x1B, 0x45, 0x00),
    str('Tel: ' + tel + '\n'),
    b(0x1B, 0x61, 0x00),
    dottedLine(),
  );

  const row = (label, val) => {
    const gap = W - label.length - 2 - val.length;
    add2(str(label + ': ' + (gap > 0 ? ' '.repeat(gap) : '') + val + '\n'));
  };
  row('Invoice',  data.id ? String(data.id).slice(0, 8) : 'N/A');
  row('Date',     data.date || new Date().toLocaleString());
  row('Customer', data.customer_name || 'Walk-in Customer');
  row('Payment',  data.payment_method || 'CASH');
  add2(lf());

  add2(
    dottedLine(),
    b(0x1B, 0x45, 0x01),
    str(padL('ITEM', 22) + padR('QTY', 5) + padR('RATE', 10) + padR('AMT', 11) + '\n'),
    b(0x1B, 0x45, 0x00),
    dottedLine(),
  );

  const formatItemName = (name, max = 22) => {
    if (name.length <= max) return name;
    return name.substring(0, max - 10) + "..." + name.slice(-7);
  };

  const items = data.items_json || data.items || [];
  items.forEach(it => {
    const name = formatItemName(it.name || 'Item', 22);
    const qNum = it.qty || 1;
    const qty  = String(qNum);
    const rate = (it.price || it.rate || 0).toFixed(2);
    const amt  = ((it.price || it.rate || 0) * qNum).toFixed(2);
    
    add2(str(padL(name, 22) + padR(qty, 5) + padR(rate, 10) + padR(amt, 11) + '\n'));
  });

  add2(dottedLine());

  const addSummaryRow = (label, amount) => {
    if (!amount || amount === '0.00' || amount === 0) return;
    add2(str(padL(label, 37) + padR(amount, 11) + '\n'));
  };

  const gross = (data.subtotal || data.gross_total || data.total_amount || 0).toFixed(2);
  add2(str(padL('Gross Total', 37) + padR('Rs.' + gross, 11) + '\n'));

  addSummaryRow('Discount', data.discount ? '-' + Number(data.discount).toFixed(2) : '0.00');
  
  if (data.tax_amount && data.tax_amount > 0) {
    const taxLabel = data.tax_rate ? `Tax (${data.tax_rate}%)` : 'Tax';
    addSummaryRow(taxLabel, '+' + Number(data.tax_amount).toFixed(2));
  }

  if (data.round_off && data.round_off !== 0) {
    const ro = Number(data.round_off);
    const sign = ro > 0 ? '+' : '';
    addSummaryRow('Round Off', sign + ro.toFixed(2));
  }

  add2(dottedLine());

  const DW  = 24; // effective chars width at double-width scale (W/2)
  const tot = (data.total_amount || 0).toFixed(2);
  const tL  = 'NET AMOUNT', tV = 'Rs.' + tot;
  const tGap = DW - tL.length - tV.length;
  add2(
    b(0x1B, 0x45, 0x01), b(0x1D, 0x21, 0x10), // Bold + Double Width ONLY (to ensure single line)
    str(tL + (tGap > 0 ? ' '.repeat(tGap) : '') + tV + '\n'),
    b(0x1D, 0x21, 0x00), b(0x1B, 0x45, 0x00),
    lf(),
  );

  // YOU SAVED rectangular box above QR code: same font style as NET AMOUNT (Bold + Double Width), ONLY this is straight single line
  const itemsSavings = items.reduce((acc, it) => {
    const mrp = Number(it.mrp) || 0;
    const price = Number(it.price || it.rate || 0);
    const qty = Number(it.qty) || 1;
    return acc + (mrp > price ? (mrp - price) * qty : 0);
  }, 0);
  const discountSavings = Number(data.discount || data.discount_amount || 0);
  const totalSaved = data.total_saved !== undefined ? Number(data.total_saved) : Math.max(0, itemsSavings + discountSavings);
  
  const savedValStr = 'Rs. ' + totalSaved.toFixed(2);
  const innerDW = 22; // 44 columns / 2 = 22 double-width characters inside box
  const sGap = innerDW - 'YOU SAVED'.length - savedValStr.length;

  add2(
    b(0x1B, 0x45, 0x01), // Bold ON
    str('\xDA' + '\xC4'.repeat(W - 2) + '\xBF\n'), // Straight single top border ┌───┐
    str('\xB3 '), // Left vertical border '│ ' (2 cols)
    b(0x1D, 0x21, 0x10), // Double Width ON (SAME FONT STYLE AS NET AMOUNT: Bold + Double Width)
    str('YOU SAVED' + ' '.repeat(Math.max(1, sGap)) + savedValStr),
    b(0x1D, 0x21, 0x00), // Double Width OFF
    b(0x1B, 0x45, 0x01), // Ensure Bold ON
    str(' \xB3\n'), // Right vertical border ' │' (2 cols)
    str('\xC0' + '\xC4'.repeat(W - 2) + '\xD9\n'), // Straight single bottom border └───┘
    b(0x1B, 0x45, 0x00), // Bold OFF
    lf(),
    b(0x1B, 0x61, 0x01),
    str('Follow us on Instagram\n'),
  );
  // ← QR injected here ←

  // POST: after QR
  addP(
    b(0x1B, 0x45, 0x01), str('@MONSOONMERIDIAN\n'), b(0x1B, 0x45, 0x00),
    b(0x1B, 0x61, 0x00),
    dottedLine(),
    b(0x1B, 0x61, 0x01),
    str('*** THANK YOU - VISIT AGAIN ***\n'),
    b(0x1B, 0x61, 0x00),
    lf(),
    b(0x1B, 0x64, 0x05),
    b(0x1D, 0x56, 0x01),
  );

  return {
    part1: Buffer.concat(part1),
    part2: Buffer.concat(part2),
    post:  Buffer.concat(post),
  };
}

// ── Label builder (Image-based for 2-up labels) ──────────────────────────────
async function buildLabelJob(images, copies = 1) {
  const chunks = [];
  
  // INIT
  chunks.push(b(0x1B, 0x40));
  
  // We'll return an array of images for the PS1 script to process
  // because bit-image conversion is already implemented in pos_print.ps1
  return chunks;
}

// ── Print via external PS1 script ──────────────────────────────────────────
async function printLabels(labelImages, copies = 1, printerName) {
  const ps1File  = path.resolve(__dirname, 'pos_print.ps1');
  const tempDir  = os.tmpdir();
  
  // Save images to temp files
  const filePaths = labelImages.map((base64, i) => {
    const filePath = path.join(tempDir, `mm_label_${Date.now()}_${i}.jpg`);
    const buffer = Buffer.from(base64.split(',')[1], 'base64');
    fs.writeFileSync(filePath, buffer);
    return filePath;
  });

  // Prepare chunks (Init + Images + Cut)
  // For simplicity, we'll reuse the Logo logic in pos_print.ps1 by sending multiple jobs or modifying ps1
  // Actually, let's modify pos_print.ps1 to handle multiple images in one JSON
  
  const jsonFile = path.join(tempDir, `mm_labels_${Date.now()}.json`);
  fs.writeFileSync(jsonFile, JSON.stringify({
    labelFiles: filePaths,
    copies: parseInt(copies),
    printer: printerName,
    cut: true
  }));

  return new Promise((resolve) => {
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1File, jsonFile
    ]);
    proc.on('close', code => {
      filePaths.forEach(p => { try { fs.unlinkSync(p); } catch {} });
      try { fs.unlinkSync(jsonFile); } catch {}
      resolve();
    });
  });
}

// ── Print via external PS1 script ──────────────────────────────────────────
async function printReceipt(data, settings, printerName, logoBits) {
  // Find logo: check production path (dist) first, then development path (public), then source path
  const prodLogo = path.resolve(__dirname, '..', 'dist', 'logo.jpg');
  const devLogo  = path.resolve(__dirname, '..', 'public', 'logo.jpg');
  const srcLogo  = path.resolve(__dirname, '..', 'src', 'assets', 'logo.jpg');
  const prodLogoPng = path.resolve(__dirname, '..', 'dist', 'logo.png');
  const devLogoPng  = path.resolve(__dirname, '..', 'public', 'logo.png');
  
  let logoPath = srcLogo;
  if (fs.existsSync(prodLogo)) logoPath = prodLogo;
  else if (fs.existsSync(prodLogoPng)) logoPath = prodLogoPng;
  else if (fs.existsSync(devLogo)) logoPath = devLogo;
  else if (fs.existsSync(devLogoPng)) logoPath = devLogoPng;

  // Use backslashes for PowerShell on Windows
  logoPath = path.normalize(logoPath);
  
  const { part1, part2, post } = buildReceipt(data, settings);
  console.log(`[PRINT] → Logo path: ${logoPath}`);

  const jsonFile = path.join(os.tmpdir(), `mm_${Date.now()}.json`);
  const ps1File  = path.resolve(__dirname, 'pos_print.ps1');

  // Robust logo discovery
  const s = settings || {};
  logoPath = s.company_logo || logoPath;
  const possiblePaths = [
    path.resolve(process.cwd(), logoPath),
    path.resolve(process.cwd(), 'src/assets/logo.jpg'),
    path.resolve(process.cwd(), 'src/assets/logo.png'),
    path.resolve(process.cwd(), 'public/logo.jpg'),
    path.resolve(process.cwd(), 'public/logo.png')
  ];
  const finalLogoPath = possiblePaths.find(p => fs.existsSync(p)) || possiblePaths[0];

  fs.writeFileSync(jsonFile, JSON.stringify({
    part1:   part1.toString('base64'),
    part2:   part2.toString('base64'),
    post:    post.toString('base64'),
    qr:      'https://instagram.com/monsoonmeridian',
    logo:    finalLogoPath,
    logoBits:    logoBits || null, // Pre-processed bits from browser
    printer:     printerName,
  }));

  return new Promise((resolve) => {
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1File, jsonFile
    ]);
    proc.stdout.on('data', d => console.log('[PS]', d.toString().trim()));
    proc.stderr.on('data', d => console.error('[PS ERR]', d.toString().trim()));
    proc.on('close', code => {
      console.log(`[PS] done, code=${code}`);
      try { fs.unlinkSync(jsonFile); } catch {}
    });
    setTimeout(resolve, 800);
  });
}

// ── Printers ────────────────────────────────────────────────────────────────
// ── Printers ────────────────────────────────────────────────────────────────
function getPrinters() {
  try {
    const cmd = 'powershell -Command "Get-CimInstance Win32_Printer | Select-Object Name, Default | ConvertTo-Json -Compress"';
    const out = execSync(cmd).toString().trim();
    if (!out) return [];
    const data = JSON.parse(out);
    const list = Array.isArray(data) ? data : [data];
    return list.map(p => ({
      name: p.Name,
      isDefault: p.Default || false
    }));
  } catch (e) {
    // Fallback: try using Get-Printer if CIM fails
    try {
        const cmd = 'powershell -Command "Get-Printer | Select-Object Name | ConvertTo-Json -Compress"';
        const out = execSync(cmd).toString().trim();
        if (!out) return [];
        const data = JSON.parse(out);
        const list = Array.isArray(data) ? data : [data];
        return list.map(p => ({
          name: p.Name,
          isDefault: false
        }));
    } catch (e2) {
        return [];
    }
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────
app.post('/print', async (req, res) => {
  console.log(`[HTTP] → Incoming print request for ID: ${req.body?.receipt?.id}`);
  try {
    const { receipt, settings, printerName, logoBits } = req.body;
    const printers = getPrinters();
    const target = printerName || printers.find(p => p.name && p.name.toUpperCase().includes('POS'))?.name || printers.find(p => p.isDefault)?.name || printers[0]?.name;
    if (!target) return res.status(500).json({ error: 'No printer found' });
    console.log(`[PRINT] → ${target}`);
    await printReceipt(receipt, settings || {}, target, logoBits || null);
    res.json({ success: true, printer: target });
  } catch (err) {
    console.error('[PRINT ERR]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/print-labels', async (req, res) => {
  console.log(`[HTTP] → Incoming label print request (${req.body?.images?.length} rows)`);
  try {
    const { images, copies, printerName } = req.body;
    if (!images || !images.length) return res.status(400).json({ error: 'No images provided' });

    const printers = getPrinters();
    const target = printerName || printers.find(p => p.name && p.name.toUpperCase().includes('POS'))?.name || printers.find(p => p.isDefault)?.name || printers[0]?.name;
    if (!target) return res.status(500).json({ error: 'No printer found' });

    await printLabels(images, copies || 1, target);
    res.json({ success: true, printer: target });
  } catch (err) {
    console.error('[LABEL PRINT ERR]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/printers', (req, res) => {
  try {
    const printers = getPrinters();
    res.json({ status: 'ok', printers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/health', (req, res) => {
  const printers = getPrinters();
  res.json({ status: 'ok', printers: printers.map(p => `${p.name}${p.isDefault ? ' (default)' : ''}`) });
});

// Clean up any stale process occupying PORT before listening
try {
  const netstat = execSync('netstat -ano', { encoding: 'utf8' });
  netstat.split('\n').forEach(line => {
    if (line.includes(`:${PORT}`) && line.includes('LISTENING')) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== String(process.pid)) {
        try { execSync(`taskkill /F /PID ${pid} >nul 2>&1`); } catch {}
      }
    }
  });
} catch {}

app.listen(PORT, '0.0.0.0', () => {
  const printers = getPrinters();
  console.log(`\n🖨️  Monsoon Meridian Print Server → http://localhost:${PORT}`);
  console.log(`   Accepting connections on all interfaces (0.0.0.0)`);
  console.log(`   Default printer: ${printers.find(p => p.isDefault)?.name || 'none'}\n`);
});

// Prevent server from crashing on unexpected errors
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL ERROR] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL ERROR] Unhandled Rejection at:', promise, 'reason:', reason);
});
