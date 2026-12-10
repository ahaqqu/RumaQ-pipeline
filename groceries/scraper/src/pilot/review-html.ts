import type { GoldPage } from '../../gold/schema.js'
import type { OcrArmComparisonPage } from './ocr-pilot.js'
import { escapeHtml } from './shared.js'

export interface ReviewPageEntry {
  pageNo: number
  hubPageNo: number
  hubSlug: string
  sourceCampaignRef: string
  evidenceSha256Hex: string
  imageWidth: number
  imageHeight: number
  imageUrl: string
  goldFile: string
  goldPage: GoldPage
  diff: OcrArmComparisonPage | null
}

export interface ReviewStudioBootstrap {
  campaignIdRef: string
  storeCode: string
  labelingGuideVersion: string
  pages: ReviewPageEntry[]
}

function safeJsonEmbed(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/**
 * Renders the self-contained local side-by-side HTML Verification Studio.
 * Zero external CDN requests, zero AI calls, strict HTML escaping on all dynamic strings.
 */
export function renderReviewStudioHtml(bootstrap: ReviewStudioBootstrap): string {
  const titleText = escapeHtml(`RumaQ Gold Verification Studio — ${bootstrap.campaignIdRef}`)
  const campaignBadge = escapeHtml(bootstrap.campaignIdRef)
  const storeBadge = escapeHtml(bootstrap.storeCode)
  const guideBadge = escapeHtml(bootstrap.labelingGuideVersion)
  const embeddedJson = safeJsonEmbed(bootstrap)

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${titleText}</title>
  <style>
    :root {
      --bg: #0f1419;
      --panel: #171f27;
      --card: #1e2833;
      --border: #2f3d4c;
      --text: #e7edf3;
      --muted: #93a4b7;
      --accent: #3b82f6;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    header {
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 10px 16px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .title { font-weight: 700; font-size: 15px; }
    .pill {
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--muted);
    }
    .pill.adjudicated { color: #86efac; border-color: #166534; background: #052e16; }
    .pill.pending { color: #fde68a; border-color: #854d0e; background: #422006; }
    .page-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab-btn {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .tab-btn.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    .workspace {
      flex: 1;
      display: grid;
      grid-template-columns: minmax(360px, 48%) 1fr;
      min-height: 0;
    }
    .left-pane {
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: #0b0f14;
    }
    .viewer-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 8px;
      font-size: 12px;
    }
    .viewer-controls { display: flex; gap: 6px; align-items: center; }
    .viewport {
      flex: 1;
      overflow: auto;
      position: relative;
      cursor: grab;
      padding: 16px;
      display: flex;
      align-items: flex-start;
      justify-content: center;
    }
    .viewport.dragging { cursor: grabbing; }
    .viewport img {
      transform-origin: top left;
      user-select: none;
      -webkit-user-drag: none;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
      border: 1px solid var(--border);
      max-width: none;
    }
    .right-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow-y: auto;
      padding: 14px 18px 40px;
      gap: 14px;
    }
    .banner {
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .banner.warn {
      border-color: #b45309;
      background: rgba(245, 158, 11, 0.14);
      color: #fde68a;
    }
    .banner.ok {
      border-color: #15803d;
      background: rgba(34, 197, 94, 0.12);
      color: #bbf7d0;
    }
    .banner.diff {
      border-color: #1d4ed8;
      background: rgba(59, 130, 246, 0.12);
    }
    .banner.error {
      border-color: #b91c1c;
      background: rgba(239, 68, 68, 0.16);
      color: #fecaca;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 6px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
      gap: 8px;
    }
    label {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 11px;
      color: var(--muted);
    }
    input, select, textarea {
      background: #10171f;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 5px 7px;
      font-size: 12px;
      font-family: inherit;
    }
    input:focus, select:focus, textarea:focus {
      outline: none;
      border-color: var(--accent);
    }
    button {
      background: #243242;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    button.primary { background: #2563eb; border-color: #3b82f6; font-weight: 600; }
    button.danger { background: #450a0a; border-color: #991b1b; color: #fecaca; }
    button.small { padding: 3px 8px; font-size: 11px; }
    .section-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
      font-weight: 700;
      margin-top: 4px;
    }
    .sub-rows { display: flex; flex-direction: column; gap: 6px; }
    .sub-row {
      display: grid;
      grid-template-columns: 100px 110px 1fr 90px auto;
      gap: 6px;
      align-items: end;
    }
    .sticky-actions {
      position: sticky;
      bottom: 0;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      z-index: 10;
    }
    ul.diff-list { margin: 6px 0 0 18px; padding: 0; font-size: 12px; }
  </style>
</head>
<body>
  <header>
    <div class="meta">
      <span class="title">RumaQ Verification Studio</span>
      <span class="pill">${campaignBadge}</span>
      <span class="pill">${storeBadge}</span>
      <span class="pill">Guide ${guideBadge}</span>
      <span id="progress-pill" class="pill">0 / 0 adjudicated</span>
    </div>
    <div id="page-tabs" class="page-tabs"></div>
  </header>

  <div class="workspace">
    <section class="left-pane">
      <div class="viewer-toolbar">
        <div id="image-meta" class="meta"></div>
        <div class="viewer-controls">
          <button type="button" id="zoom-out-btn" class="small">Zoom -</button>
          <button type="button" id="zoom-fit-btn" class="small">Fit</button>
          <button type="button" id="zoom-100-btn" class="small">100%</button>
          <button type="button" id="zoom-in-btn" class="small">Zoom +</button>
          <span id="zoom-label" class="pill">100%</span>
        </div>
      </div>
      <div id="image-viewport" class="viewport">
        <img id="page-image" alt="Brochure page" />
      </div>
    </section>

    <section id="right-pane" class="right-pane">
      <div id="status-banner" class="banner" style="display:none"></div>

      <div class="card">
        <div class="card-header">
          <strong>Mandatory Visual Count &amp; Page Metadata</strong>
          <span id="page-status-badge" class="pill pending">pending</span>
        </div>
        <div class="grid">
          <label>
            Printed Price Tiles Counted on Image (verifiedTileCount) *
            <input id="verified-tile-count" type="number" min="0" step="1" placeholder="Count every printed priced tile" />
          </label>
          <label>
            Page Type
            <select id="page-type">
              <option value="cover">cover</option>
              <option value="product_grid">product_grid</option>
              <option value="flyer">flyer</option>
              <option value="promo_koran">promo_koran</option>
              <option value="banner_only">banner_only</option>
            </select>
          </label>
          <label>
            Verified By (labeledBy)
            <input id="labeled-by" type="text" placeholder="owner" />
          </label>
        </div>
        <div class="grid">
          <label>
            Page Validity Raw Text
            <input id="page-validity-raw" type="text" placeholder="e.g. 7 - 10 Des 2026" />
          </label>
          <label>
            Page Valid From (YYYY-MM-DD)
            <input id="page-validity-from" type="text" placeholder="YYYY-MM-DD" />
          </label>
          <label>
            Page Valid Until (YYYY-MM-DD)
            <input id="page-validity-until" type="text" placeholder="YYYY-MM-DD" />
          </label>
        </div>
      </div>

      <div id="bias-guard-banner" class="banner warn"></div>
      <div id="diff-banner" class="banner diff"></div>

      <div class="section-title">
        <span id="priced-tiles-heading">Priced Tiles (0)</span>
        <button type="button" id="add-tile-btn" class="small">+ Add Priced Tile</button>
      </div>
      <div id="priced-tiles-container" class="sub-rows"></div>

      <div class="section-title">
        <span id="no-price-heading">No-Price Regions (0)</span>
        <button type="button" id="add-no-price-btn" class="small">+ Add No-Price Region</button>
      </div>
      <div id="no-price-container" class="sub-rows"></div>

      <div class="section-title">
        <span id="omissions-heading">Deliberate Omissions (0)</span>
        <button type="button" id="add-omission-btn" class="small">+ Add Deliberate Omission</button>
      </div>
      <div id="omissions-container" class="sub-rows"></div>

      <div class="sticky-actions">
        <span id="save-hint" style="font-size:12px;color:var(--muted)">Ready</span>
        <div style="display:flex;gap:8px;">
          <button type="button" id="download-json-btn">Download JSON</button>
          <button type="button" id="save-page-btn" class="primary">Save Verified Page</button>
        </div>
      </div>
    </section>
  </div>

  <script id="pilot-bootstrap" type="application/json">${embeddedJson}</script>
  <script>
    (function () {
      const bootstrap = JSON.parse(document.getElementById('pilot-bootstrap').textContent || '{}');
      const pages = Array.isArray(bootstrap.pages) ? bootstrap.pages : [];
      let activeIndex = 0;
      let zoom = 1;

      function esc(val) {
        return String(val ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;')
          .replaceAll("'", '&#39;');
      }

      function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else if (k === 'textContent') node.textContent = v;
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
            else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
          }
        }
        if (Array.isArray(children)) {
          for (const c of children) {
            if (c !== null && c !== undefined) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
          }
        }
        return node;
      }

      function splitRegions(goldPage) {
        const pricedTiles = [];
        const noPriceRegions = [];
        const deliberateOmissions = [];
        for (const r of goldPage.regions || []) {
          if (r.kind === 'priced_tile') pricedTiles.push(r);
          else if (r.kind === 'no_price_region') noPriceRegions.push(r);
          else if (r.kind === 'deliberate_omission') deliberateOmissions.push(r);
        }
        return { pricedTiles, noPriceRegions, deliberateOmissions };
      }

      function rebuildRegions(goldPage, pricedTiles, noPriceRegions, deliberateOmissions) {
        const regions = [];
        pricedTiles.forEach((t, idx) => {
          regions.push({ ...t, kind: 'priced_tile', tileNo: idx + 1 });
        });
        noPriceRegions.forEach((r, idx) => {
          regions.push({ ...r, kind: 'no_price_region', regionNo: idx + 1 });
        });
        deliberateOmissions.forEach((o, idx) => {
          regions.push({ ...o, kind: 'deliberate_omission', omissionNo: idx + 1 });
        });
        goldPage.regions = regions;
      }

      function currentEntry() {
        return pages[activeIndex];
      }

      function updateProgress() {
        const adj = pages.filter((p) => p.goldPage.adjudicationStatus === 'adjudicated').length;
        document.getElementById('progress-pill').textContent = adj + ' / ' + pages.length + ' adjudicated';
      }

      function renderTabs() {
        const tabs = document.getElementById('page-tabs');
        tabs.innerHTML = '';
        pages.forEach((entry, idx) => {
          const status = entry.goldPage.adjudicationStatus === 'adjudicated' ? 'adjudicated' : 'pending';
          const btn = el('button', {
            type: 'button',
            className: 'tab-btn' + (idx === activeIndex ? ' active' : ''),
            onClick: () => { activeIndex = idx; renderAll(); }
          }, [
            el('span', { textContent: 'Page ' + entry.pageNo }),
            el('span', { className: 'pill ' + status, textContent: status })
          ]);
          tabs.appendChild(btn);
        });
      }

      function updateBiasGuard() {
        const entry = currentEntry();
        const { pricedTiles } = splitRegions(entry.goldPage);
        const count = entry.goldPage.verifiedTileCount;
        const banner = document.getElementById('bias-guard-banner');
        const saveBtn = document.getElementById('save-page-btn');
        if (count === null || count === undefined || !Number.isInteger(count) || count < 0) {
          banner.className = 'banner warn';
          banner.textContent = 'Bias Guard: Enter the printed price tiles counted visually on the image (current priced_tile rows: ' + pricedTiles.length + ') before saving.';
          saveBtn.disabled = true;
          return;
        }
        if (count !== pricedTiles.length) {
          banner.className = 'banner warn';
          banner.textContent = 'Bias Guard Mismatch: You counted ' + count + ' printed tile(s), but there are ' + pricedTiles.length + ' priced_tile row(s). Add or remove rows until they match.';
          saveBtn.disabled = true;
          return;
        }
        banner.className = 'banner ok';
        banner.textContent = 'Tile Count Verified: ' + count + ' printed tile(s) match ' + pricedTiles.length + ' priced_tile row(s).';
        saveBtn.disabled = false;
      }

      function renderDiffBanner() {
        const entry = currentEntry();
        const banner = document.getElementById('diff-banner');
        banner.innerHTML = '';
        if (!entry.diff) {
          banner.appendChild(el('strong', { textContent: 'High vs Medium Diff: ' }));
          banner.appendChild(document.createTextNode('No dual-arm diff loaded for this page.'));
          return;
        }
        const diffs = entry.diff.differences || [];
        banner.appendChild(el('strong', {
          textContent: 'High vs Medium Diff (' + diffs.length + ' difference' + (diffs.length === 1 ? '' : 's') + '): '
        }));
        if (diffs.length === 0) {
          banner.appendChild(document.createTextNode('High and medium arms agree on this page.'));
          return;
        }
        const ul = el('ul', { className: 'diff-list' });
        for (const d of diffs) {
          ul.appendChild(el('li', { textContent: d.summary }));
        }
        banner.appendChild(ul);
      }

      function applyZoom() {
        const img = document.getElementById('page-image');
        const entry = currentEntry();
        if (!entry) return;
        img.style.width = Math.round(entry.imageWidth * zoom) + 'px';
        img.style.height = Math.round(entry.imageHeight * zoom) + 'px';
        document.getElementById('zoom-label').textContent = Math.round(zoom * 100) + '%';
      }

      function fitImage() {
        const vp = document.getElementById('image-viewport');
        const entry = currentEntry();
        if (!entry) return;
        const avail = Math.max(200, vp.clientWidth - 40);
        zoom = Math.min(1.5, Math.max(0.25, avail / entry.imageWidth));
        applyZoom();
      }

      function nullIfBlank(val) {
        const t = String(val ?? '').trim();
        return t.length === 0 ? null : t;
      }

      function numOrNull(val) {
        const t = String(val ?? '').trim();
        if (!t) return null;
        const n = Number(t);
        return Number.isFinite(n) ? n : null;
      }

      function makeInput(labelText, value, onInput, type = 'text', placeholder = '') {
        const input = el('input', { type, value: value ?? '', placeholder });
        input.addEventListener('input', (e) => onInput(e.target.value));
        return el('label', {}, [labelText, input]);
      }

      function makeSelect(labelText, value, options, onChange) {
        const sel = el('select', {});
        for (const opt of options) {
          const o = el('option', { value: opt, textContent: opt });
          if (opt === value) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('change', (e) => onChange(e.target.value));
        return el('label', {}, [labelText, sel]);
      }

      function renderPricedTiles() {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        document.getElementById('priced-tiles-heading').textContent = 'Priced Tiles (' + pricedTiles.length + ')';
        const container = document.getElementById('priced-tiles-container');
        container.innerHTML = '';

        pricedTiles.forEach((tile, idx) => {
          const sync = () => {
            rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
            updateBiasGuard();
          };

          const card = el('div', { className: 'card' });
          const header = el('div', { className: 'card-header' }, [
            el('strong', { textContent: 'Tile #' + (idx + 1) + ' — ' + (tile.name || 'Untitled') }),
            el('button', {
              type: 'button',
              className: 'danger small',
              textContent: 'Remove Tile',
              onClick: () => {
                pricedTiles.splice(idx, 1);
                sync();
                renderPricedTiles();
              }
            })
          ]);
          card.appendChild(header);

          card.appendChild(el('div', { className: 'grid' }, [
            makeInput('Product Name *', tile.name, (v) => { tile.name = v; sync(); }),
            makeInput('Brand', tile.brand, (v) => { tile.brand = nullIfBlank(v); sync(); }),
            makeInput('Pack', tile.pack, (v) => { tile.pack = nullIfBlank(v); sync(); }),
            makeInput('Form', tile.form, (v) => { tile.form = nullIfBlank(v); sync(); }),
            makeInput('Variant', tile.variant, (v) => { tile.variant = nullIfBlank(v); sync(); })
          ]));

          card.appendChild(el('div', { className: 'grid' }, [
            makeInput('Size Raw', tile.size ? tile.size.raw : '', (v) => {
              const raw = nullIfBlank(v);
              if (!raw) tile.size = null;
              else tile.size = {
                raw,
                value: tile.size?.value ?? null,
                unit: tile.size?.unit ?? null
              };
              sync();
            }),
            makeInput('Size Value', tile.size && tile.size.value !== null ? tile.size.value : '', (v) => {
              const num = numOrNull(v);
              if (tile.size) tile.size.value = num;
              else if (num !== null) tile.size = { raw: String(num), value: num, unit: null };
              sync();
            }, 'number'),
            makeInput('Size Unit', tile.size && tile.size.unit ? tile.size.unit : '', (v) => {
              const unit = nullIfBlank(v);
              if (tile.size) tile.size.unit = unit;
              sync();
            }),
            makeSelect('Disposition', tile.expectedDisposition, ['accepted', 'quarantined', 'rejected', 'blocker'], (v) => {
              tile.expectedDisposition = v;
              if (v === 'accepted') tile.expectedReasonCode = null;
              sync();
            }),
            makeSelect('Identity Disposition', tile.expectedIdentityDisposition, [
              'ambiguous_requires_review',
              'multi_variant_quarantine',
              'new_product_requires_approval',
              'attach_existing_approved',
              'not_applicable'
            ], (v) => { tile.expectedIdentityDisposition = v; sync(); }),
            makeInput('Reason Code', tile.expectedReasonCode, (v) => { tile.expectedReasonCode = nullIfBlank(v); sync(); })
          ]));

          // Price roles
          const rolesBox = el('div', { className: 'sub-rows' });
          rolesBox.appendChild(el('div', { className: 'section-title' }, [
            el('span', { textContent: 'Price Roles (' + tile.priceRoles.length + ')' }),
            el('button', {
              type: 'button',
              className: 'small',
              textContent: '+ Add Price Role',
              onClick: () => {
                tile.priceRoles.push({ basis: 'shelf', amountIdr: 1000, literalPriceText: 'Rp 1.000', perUnitBasis: null });
                sync();
                renderPricedTiles();
              }
            })
          ]));

          tile.priceRoles.forEach((role, rIdx) => {
            rolesBox.appendChild(el('div', { className: 'sub-row' }, [
              makeSelect('Basis', role.basis, ['shelf', 'member'], (v) => { role.basis = v; sync(); }),
              makeInput('Amount IDR', role.amountIdr, (v) => { role.amountIdr = Math.max(1, parseInt(v || '0', 10) || 0); sync(); }, 'number'),
              makeInput('Literal Price Text', role.literalPriceText, (v) => { role.literalPriceText = v; sync(); }),
              makeInput('Per Unit', role.perUnitBasis, (v) => { role.perUnitBasis = nullIfBlank(v); sync(); }),
              el('button', {
                type: 'button',
                className: 'danger small',
                textContent: 'X',
                onClick: () => {
                  tile.priceRoles.splice(rIdx, 1);
                  sync();
                  renderPricedTiles();
                }
              })
            ]));
          });
          card.appendChild(rolesBox);

          // Original price, member price, quantity limit, validDates, multiBuy, notes
          card.appendChild(el('div', { className: 'grid' }, [
            makeInput('Original Price IDR', tile.originalPrice ? tile.originalPrice.amountIdr : '', (v) => {
              const amt = numOrNull(v);
              if (amt === null) tile.originalPrice = null;
              else tile.originalPrice = {
                amountIdr: Math.round(amt),
                literalPriceText: (tile.originalPrice && tile.originalPrice.literalPriceText) || ('Rp ' + Math.round(amt)),
                referenceBasis: 'printed_original'
              };
              sync();
            }, 'number'),
            makeInput('Original Price Text', tile.originalPrice ? tile.originalPrice.literalPriceText : '', (v) => {
              const t = nullIfBlank(v);
              if (tile.originalPrice && t) tile.originalPrice.literalPriceText = t;
              sync();
            }),
            makeInput('Member Price IDR', tile.memberPrice ? tile.memberPrice.amountIdr : '', (v) => {
              const amt = numOrNull(v);
              if (amt === null) tile.memberPrice = null;
              else tile.memberPrice = {
                amountIdr: Math.round(amt),
                literalPriceText: (tile.memberPrice && tile.memberPrice.literalPriceText) || ('Rp ' + Math.round(amt)),
                program: (tile.memberPrice && tile.memberPrice.program) || 'My Super Indo'
              };
              sync();
            }, 'number'),
            makeInput('Member Program', tile.memberPrice ? tile.memberPrice.program : '', (v) => {
              const t = nullIfBlank(v);
              if (tile.memberPrice && t) tile.memberPrice.program = t;
              sync();
            }),
            makeInput('Promo Labels (comma-sep)', (tile.promoConditions.promoLabels || []).join(', '), (v) => {
              tile.promoConditions.promoLabels = v.split(',').map((s) => s.trim()).filter(Boolean);
              sync();
            })
          ]));

          card.appendChild(el('div', { className: 'grid' }, [
            makeInput('MultiBuy Qty', tile.promoConditions.multiBuy ? tile.promoConditions.multiBuy.quantity : '', (v) => {
              const qty = numOrNull(v);
              if (qty === null || qty < 2) { tile.promoConditions.multiBuy = null; }
              else {
                const mb = tile.promoConditions.multiBuy || { quantity: 2, basis: 'total', amountIdr: 1000, literalText: 'Beli ' + qty };
                mb.quantity = Math.round(qty);
                tile.promoConditions.multiBuy = mb;
              }
              sync();
            }, 'number'),
            makeSelect('MultiBuy Basis', tile.promoConditions.multiBuy ? tile.promoConditions.multiBuy.basis : 'total', ['total', 'per_unit'], (v) => {
              if (tile.promoConditions.multiBuy) tile.promoConditions.multiBuy.basis = v;
              sync();
            }),
            makeInput('MultiBuy Amount IDR', tile.promoConditions.multiBuy ? tile.promoConditions.multiBuy.amountIdr : '', (v) => {
              const amt = numOrNull(v);
              if (tile.promoConditions.multiBuy && amt !== null) tile.promoConditions.multiBuy.amountIdr = Math.round(amt);
              sync();
            }, 'number'),
            makeInput('Quantity Limit Max', tile.quantityLimit ? tile.quantityLimit.maxQty : '', (v) => {
              const q = numOrNull(v);
              if (q === null || q < 1) tile.quantityLimit = null;
              else {
                const ql = tile.quantityLimit || { maxQty: 1, unit: null, scope: 'unspecified', literalText: 'maks. ' + q };
                ql.maxQty = Math.round(q);
                tile.quantityLimit = ql;
              }
              sync();
            }, 'number'),
            makeInput('Quantity Limit Text', tile.quantityLimit ? tile.quantityLimit.literalText : '', (v) => {
              const t = nullIfBlank(v);
              if (tile.quantityLimit && t) tile.quantityLimit.literalText = t;
              sync();
            })
          ]));

          card.appendChild(el('div', { className: 'grid' }, [
            makeInput('Valid From', tile.validDates ? tile.validDates.validFrom : '', (v) => {
              const val = nullIfBlank(v);
              if (!val) tile.validDates = null;
              else {
                const vd = tile.validDates || { validFrom: val, validUntilInclusive: val, literalText: val, source: 'tile' };
                vd.validFrom = val;
                tile.validDates = vd;
              }
              sync();
            }),
            makeInput('Valid Until', tile.validDates ? tile.validDates.validUntilInclusive : '', (v) => {
              const val = nullIfBlank(v);
              if (tile.validDates && val) tile.validDates.validUntilInclusive = val;
              sync();
            }),
            makeSelect('Date Source', tile.validDates ? tile.validDates.source : 'page_header', ['tile', 'page_header', 'campaign_cover'], (v) => {
              if (tile.validDates) tile.validDates.source = v;
              sync();
            }),
            makeInput('Notes', tile.notes, (v) => { tile.notes = nullIfBlank(v); sync(); })
          ]));

          container.appendChild(card);
        });
      }

      function renderNoPriceRegions() {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        document.getElementById('no-price-heading').textContent = 'No-Price Regions (' + noPriceRegions.length + ')';
        const container = document.getElementById('no-price-container');
        container.innerHTML = '';

        noPriceRegions.forEach((region, idx) => {
          const sync = () => rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
          const card = el('div', { className: 'card' }, [
            el('div', { className: 'grid' }, [
              makeSelect('Category', region.category, ['masthead', 'validity_header', 'brand_banner', 'payment_banner', 'disclaimer', 'decorative'], (v) => { region.category = v; sync(); }),
              makeInput('Literal Text', region.literalText, (v) => { region.literalText = v; sync(); }),
              el('div', { style: 'display:flex;align-items:end;' }, [
                el('button', {
                  type: 'button',
                  className: 'danger small',
                  textContent: 'Remove',
                  onClick: () => {
                    noPriceRegions.splice(idx, 1);
                    sync();
                    renderNoPriceRegions();
                  }
                })
              ])
            ])
          ]);
          container.appendChild(card);
        });
      }

      function renderOmissions() {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        document.getElementById('omissions-heading').textContent = 'Deliberate Omissions (' + deliberateOmissions.length + ')';
        const container = document.getElementById('omissions-container');
        container.innerHTML = '';

        deliberateOmissions.forEach((om, idx) => {
          const sync = () => rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
          const card = el('div', { className: 'card' }, [
            el('div', { className: 'grid' }, [
              makeSelect('Omission Code', om.omissionCode, [
                'percent_discount_only_no_price',
                'harga_mulai_multi_sku',
                'bundle_without_unit_clarity',
                'non_grocery_service',
                'out_of_region_callout',
                'illegible_source_print'
              ], (v) => { om.omissionCode = v; sync(); }),
              makeInput('Literal Text', om.literalText, (v) => { om.literalText = v; sync(); }),
              makeInput('Rationale', om.rationale, (v) => { om.rationale = v; sync(); }),
              el('div', { style: 'display:flex;align-items:end;' }, [
                el('button', {
                  type: 'button',
                  className: 'danger small',
                  textContent: 'Remove',
                  onClick: () => {
                    deliberateOmissions.splice(idx, 1);
                    sync();
                    renderOmissions();
                  }
                })
              ])
            ])
          ]);
          container.appendChild(card);
        });
      }

      function renderAll() {
        const entry = currentEntry();
        if (!entry) return;
        updateProgress();
        renderTabs();

        const img = document.getElementById('page-image');
        img.src = entry.imageUrl;
        document.getElementById('image-meta').textContent =
          'Page ' + entry.pageNo + ' (' + entry.hubSlug + ') · ' +
          entry.imageWidth + 'x' + entry.imageHeight + ' · sha256:' + entry.evidenceSha256Hex.slice(0, 12);

        const gp = entry.goldPage;
        const badge = document.getElementById('page-status-badge');
        badge.className = 'pill ' + (gp.adjudicationStatus === 'adjudicated' ? 'adjudicated' : 'pending');
        badge.textContent = gp.adjudicationStatus;

        const vtcInput = document.getElementById('verified-tile-count');
        vtcInput.value = gp.verifiedTileCount === null || gp.verifiedTileCount === undefined ? '' : String(gp.verifiedTileCount);
        document.getElementById('page-type').value = gp.pageType;
        document.getElementById('labeled-by').value = gp.labeledBy || '';
        document.getElementById('page-validity-raw').value = gp.printedPageValidity ? gp.printedPageValidity.rawText : '';
        document.getElementById('page-validity-from').value = gp.printedPageValidity ? gp.printedPageValidity.validFrom : '';
        document.getElementById('page-validity-until').value = gp.printedPageValidity ? gp.printedPageValidity.validUntilInclusive : '';

        renderDiffBanner();
        renderPricedTiles();
        renderNoPriceRegions();
        renderOmissions();
        updateBiasGuard();
        fitImage();
      }

      function showStatus(kind, msg) {
        const b = document.getElementById('status-banner');
        b.style.display = 'block';
        b.className = 'banner ' + kind;
        b.textContent = msg;
      }

      document.getElementById('verified-tile-count').addEventListener('input', (e) => {
        const entry = currentEntry();
        const raw = e.target.value.trim();
        entry.goldPage.verifiedTileCount = raw === '' ? null : Math.max(0, parseInt(raw, 10));
        if (Number.isNaN(entry.goldPage.verifiedTileCount)) entry.goldPage.verifiedTileCount = null;
        updateBiasGuard();
      });

      document.getElementById('page-type').addEventListener('change', (e) => {
        currentEntry().goldPage.pageType = e.target.value;
      });
      document.getElementById('labeled-by').addEventListener('input', (e) => {
        currentEntry().goldPage.labeledBy = e.target.value;
      });

      function updatePageValidity() {
        const gp = currentEntry().goldPage;
        const rawText = document.getElementById('page-validity-raw').value.trim();
        const validFrom = document.getElementById('page-validity-from').value.trim();
        const validUntilInclusive = document.getElementById('page-validity-until').value.trim();
        if (!rawText && !validFrom && !validUntilInclusive) {
          gp.printedPageValidity = null;
        } else {
          gp.printedPageValidity = { rawText, validFrom, validUntilInclusive };
        }
      }
      document.getElementById('page-validity-raw').addEventListener('input', updatePageValidity);
      document.getElementById('page-validity-from').addEventListener('input', updatePageValidity);
      document.getElementById('page-validity-until').addEventListener('input', updatePageValidity);

      document.getElementById('add-tile-btn').addEventListener('click', () => {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        pricedTiles.push({
          kind: 'priced_tile',
          tileNo: pricedTiles.length + 1,
          evidenceBbox: null,
          name: 'New Product',
          brand: null,
          size: null,
          pack: null,
          form: null,
          variant: null,
          priceRoles: [{ basis: 'shelf', amountIdr: 1000, literalPriceText: 'Rp 1.000', perUnitBasis: null }],
          memberPrice: null,
          originalPrice: null,
          promoConditions: { promoLabels: [], multiBuy: null, paymentOrChannelCondition: null, regionalNote: null },
          quantityLimit: null,
          validDates: entry.goldPage.printedPageValidity ? {
            validFrom: entry.goldPage.printedPageValidity.validFrom,
            validUntilInclusive: entry.goldPage.printedPageValidity.validUntilInclusive,
            literalText: entry.goldPage.printedPageValidity.rawText,
            source: 'page_header'
          } : null,
          expectedDisposition: 'accepted',
          expectedIdentityDisposition: 'ambiguous_requires_review',
          expectedReasonCode: null,
          notes: null
        });
        rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
        renderPricedTiles();
        updateBiasGuard();
      });

      document.getElementById('add-no-price-btn').addEventListener('click', () => {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        noPriceRegions.push({
          kind: 'no_price_region',
          regionNo: noPriceRegions.length + 1,
          evidenceBbox: null,
          category: 'brand_banner',
          literalText: 'Banner'
        });
        rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
        renderNoPriceRegions();
      });

      document.getElementById('add-omission-btn').addEventListener('click', () => {
        const entry = currentEntry();
        const { pricedTiles, noPriceRegions, deliberateOmissions } = splitRegions(entry.goldPage);
        deliberateOmissions.push({
          kind: 'deliberate_omission',
          omissionNo: deliberateOmissions.length + 1,
          evidenceBbox: null,
          literalText: 'Omitted callout',
          omissionCode: 'percent_discount_only_no_price',
          rationale: 'No Rupiah price printed'
        });
        rebuildRegions(entry.goldPage, pricedTiles, noPriceRegions, deliberateOmissions);
        renderOmissions();
      });

      document.getElementById('zoom-in-btn').addEventListener('click', () => { zoom = Math.min(3, zoom * 1.2); applyZoom(); });
      document.getElementById('zoom-out-btn').addEventListener('click', () => { zoom = Math.max(0.25, zoom / 1.2); applyZoom(); });
      document.getElementById('zoom-100-btn').addEventListener('click', () => { zoom = 1; applyZoom(); });
      document.getElementById('zoom-fit-btn').addEventListener('click', fitImage);

      // Drag-to-pan on viewport
      const vp = document.getElementById('image-viewport');
      let dragging = false;
      let startX = 0, startY = 0, scrollStartX = 0, scrollStartY = 0;
      vp.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        vp.classList.add('dragging');
        startX = e.clientX;
        startY = e.clientY;
        scrollStartX = vp.scrollLeft;
        scrollStartY = vp.scrollTop;
      });
      window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        vp.scrollLeft = scrollStartX - (e.clientX - startX);
        vp.scrollTop = scrollStartY - (e.clientY - startY);
      });
      window.addEventListener('mouseup', () => {
        dragging = false;
        vp.classList.remove('dragging');
      });

      document.getElementById('download-json-btn').addEventListener('click', () => {
        const entry = currentEntry();
        const payload = { ...entry.goldPage, adjudicationStatus: 'adjudicated' };
        const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'page-' + String(entry.pageNo).padStart(2, '0') + '.gold.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      });

      document.getElementById('save-page-btn').addEventListener('click', async () => {
        const entry = currentEntry();
        const payload = {
          ...entry.goldPage,
          adjudicationStatus: 'adjudicated',
          labeledAt: new Date().toISOString()
        };
        document.getElementById('save-hint').textContent = 'Saving...';
        try {
          const resp = await fetch('/api/pages/' + entry.pageNo, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            showStatus('error', 'Save failed: ' + (data.error || ('HTTP ' + resp.status)));
            document.getElementById('save-hint').textContent = 'Save failed';
            return;
          }
          entry.goldPage = data.page;
          showStatus('ok', 'Saved page-' + String(entry.pageNo).padStart(2, '0') + '.gold.json (adjudicated).');
          document.getElementById('save-hint').textContent = 'Saved ' + new Date().toLocaleTimeString();
          renderAll();
        } catch (err) {
          showStatus('error', 'Network error saving page: ' + String(err));
          document.getElementById('save-hint').textContent = 'Error';
        }
      });

      renderAll();
    })();
  </script>
</body>
</html>
`
}
