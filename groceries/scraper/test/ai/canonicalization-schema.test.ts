import { describe, expect, it } from 'vite-plus/test'

import {
  buildCanonicalizationPrompt,
  CANONICAL_PACK_LABELS,
  CANONICALIZATION_JSON_SCHEMA,
  CANONICALIZATION_PROMPT_INSTRUCTIONS,
  CANONICALIZATION_PROMPT_VERSION,
  CANONICALIZATION_SCHEMA_VERSION,
  formatCanonicalSizeLabel,
  sanitizeAndValidateCanonicalizationPayload,
  stripLeadingBrandFromName,
} from '../../src/ai/canonicalization-schema.js'
import type { CanonicalizationInputItem } from '../../src/ai/ports.js'

const ID_1 = '01930000-0000-7000-8000-000000000001'
const ID_2 = '01930000-0000-7000-8000-000000000002'

describe('canonicalization schema, deterministic sanitizers, and prompt', () => {
  it('pins prompt/schema version constants and closed 12-value packLabel enum', () => {
    expect(CANONICALIZATION_PROMPT_VERSION).toBe('sku-canonicalize-v1')
    expect(CANONICALIZATION_SCHEMA_VERSION).toBe('sku-canonicalize-v1')
    expect(CANONICAL_PACK_LABELS).toEqual([
      'Bag',
      'Pouch',
      'Botol',
      'Box',
      'Kaleng',
      'Pack',
      'Sachet',
      'Cup',
      'Tub',
      'Toples',
      'Karton',
      'Tepak',
    ])
    expect(CANONICALIZATION_JSON_SCHEMA).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
    })
  })

  it('embeds CANONICAL_SKU_STANDARD Rules S1, S2, S3 and all pack labels in prompt', () => {
    const sample: CanonicalizationInputItem[] = [
      {
        extractionItemId: ID_1,
        tileNo: 1,
        rawName: "MAMY POKO DIAPERS BABY PANTS BOY & GIRL BAG L52'S, XL46'S, XXL38'S",
        rawBrand: 'MamyPoko',
        sizeRaw: "L52'S, XL46'S, XXL38'S",
        sizeValue: null,
        sizeUnit: null,
        pack: 'BAG',
        form: 'Pants',
        variant: null,
        shelfPriceIdr: 129900,
        memberPriceIdr: null,
        promoLabels: ['Harga Spesial'],
        notes: null,
      },
    ]
    const prompt = buildCanonicalizationPrompt(sample)
    expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain('Rule S1')
    expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain('Rule S2')
    expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain('Rule S3')
    expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain('harga_mulai_unresolved_variant')
    expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain('missing_counts_verify_brochure')
    for (const label of CANONICAL_PACK_LABELS) {
      expect(CANONICALIZATION_PROMPT_INSTRUCTIONS).toContain(label)
    }
    expect(prompt).toContain(ID_1)
    expect(prompt).toContain('MAMY POKO DIAPERS BABY PANTS')
  })

  it('formats canonical sizeLabel deterministically matching CANONICAL_SKU_STANDARD', () => {
    expect(formatCanonicalSizeLabel(52, 'pcs', 1)).toBe('52 pcs')
    expect(formatCanonicalSizeLabel(540, 'g', 1)).toBe('540 g')
    expect(formatCanonicalSizeLabel(1000, 'g', 1)).toBe('1 kg')
    expect(formatCanonicalSizeLabel(1500, 'g', 1)).toBe('1.5 kg')
    expect(formatCanonicalSizeLabel(250, 'ml', 1)).toBe('250 ml')
    expect(formatCanonicalSizeLabel(2000, 'ml', 1)).toBe('2 L')
    expect(formatCanonicalSizeLabel(200, 'ml', 6)).toBe('6 × 200 ml')
    expect(formatCanonicalSizeLabel(null, null, 1)).toBeNull()
    expect(formatCanonicalSizeLabel(0, 'g', 1)).toBeNull()
    expect(formatCanonicalSizeLabel(100, 'g', 0)).toBeNull()
  })

  it('strips accidental leading brand duplication from name without emptying it', () => {
    expect(stripLeadingBrandFromName('Bango Kecap Manis', 'Bango')).toBe('Kecap Manis')
    expect(stripLeadingBrandFromName('INDOMIE - Mi Goreng', 'Indomie')).toBe('Mi Goreng')
    expect(stripLeadingBrandFromName('MamyPoko', 'MamyPoko')).toBe('MamyPoko')
    expect(stripLeadingBrandFromName('Ultra Milk Susu UHT', null)).toBe('Ultra Milk Susu UHT')
    expect(stripLeadingBrandFromName('Susu UHT', 'Ultra Milk')).toBe('Susu UHT')
  })

  it('validates 1:1 coverage, sanitizes brand duplication, and derives sizeLabel', () => {
    const raw = {
      items: [
        {
          extractionItemId: ID_2,
          brand: 'Ultra Milk',
          name: 'Ultra Milk Susu UHT',
          variant: 'Semua Varian',
          sizeValue: 250,
          sizeUnit: 'ml',
          packCount: 1,
          packLabel: 'Tepak',
          form: ' ',
          isMultiSizeBundle: false,
          suggestedSplitSkus: [],
          notes: '',
        },
        {
          extractionItemId: ID_1,
          brand: 'MamyPoko',
          name: 'MamyPoko Pants Boy & Girl',
          variant: 'L / XL',
          sizeValue: null,
          sizeUnit: null,
          packCount: 1,
          packLabel: 'Bag',
          form: 'Celana',
          isMultiSizeBundle: true,
          suggestedSplitSkus: [
            {
              brand: 'MamyPoko',
              name: 'MamyPoko Pants Boy & Girl',
              variant: 'L',
              sizeValue: 52,
              sizeUnit: 'pcs',
              packCount: 1,
              packLabel: 'Bag',
              form: 'Celana',
              shelfPriceIdr: 129900,
              memberPriceIdr: null,
            },
            {
              brand: 'MamyPoko',
              name: 'Pants Boy & Girl',
              variant: 'XL',
              sizeValue: 46,
              sizeUnit: 'pcs',
              packCount: 1,
              packLabel: 'Bag',
              form: 'Celana',
              shelfPriceIdr: 129900,
              memberPriceIdr: null,
            },
          ],
          notes: null,
        },
      ],
    }

    const res = sanitizeAndValidateCanonicalizationPayload(raw, [ID_1, ID_2])
    expect(res.ok).toBe(true)
    if (!res.ok) return

    // Ordered to match expectedItemIds [ID_1, ID_2]
    expect(res.items.map((i) => i.extractionItemId)).toEqual([ID_1, ID_2])
    expect(res.items[0]!.name).toBe('Pants Boy & Girl')
    expect(res.items[0]!.sizeLabel).toBeNull()
    expect(res.items[0]!.suggestedSplitSkus[0]!.name).toBe('Pants Boy & Girl')
    expect(res.items[1]!.name).toBe('Susu UHT')
    expect(res.items[1]!.sizeLabel).toBe('250 ml')
    expect(res.items[1]!.form).toBeNull()
    expect(res.items[1]!.notes).toBeNull()
  })

  it('rejects missing, duplicate, or hallucinated IDs and invalid pairing/split bounds', () => {
    const validOne = {
      extractionItemId: ID_1,
      brand: 'Bango',
      name: 'Kecap Manis',
      variant: null,
      sizeValue: 520,
      sizeUnit: 'ml',
      packCount: 1,
      packLabel: 'Pouch',
      form: null,
      isMultiSizeBundle: false,
      suggestedSplitSkus: [],
      notes: null,
    }

    // Missing ID_2
    expect(sanitizeAndValidateCanonicalizationPayload({ items: [validOne] }, [ID_1, ID_2]).ok).toBe(
      false
    )

    // Duplicate ID_1
    expect(
      sanitizeAndValidateCanonicalizationPayload({ items: [validOne, validOne] }, [ID_1, ID_2]).ok
    ).toBe(false)

    // Hallucinated ID
    expect(
      sanitizeAndValidateCanonicalizationPayload(
        { items: [{ ...validOne, extractionItemId: ID_2 }] },
        [ID_1]
      ).ok
    ).toBe(false)

    // Unpaired sizeValue / sizeUnit
    expect(
      sanitizeAndValidateCanonicalizationPayload({ items: [{ ...validOne, sizeUnit: null }] }, [
        ID_1,
      ]).ok
    ).toBe(false)

    // Invalid packLabel outside closed 12-value enum
    expect(
      sanitizeAndValidateCanonicalizationPayload(
        { items: [{ ...validOne, packLabel: 'Refill' }] },
        [ID_1]
      ).ok
    ).toBe(false)

    // suggestedSplitSkus length === 1 when isMultiSizeBundle === true
    expect(
      sanitizeAndValidateCanonicalizationPayload(
        {
          items: [
            {
              ...validOne,
              sizeValue: null,
              sizeUnit: null,
              isMultiSizeBundle: true,
              suggestedSplitSkus: [
                {
                  brand: 'Bango',
                  name: 'Kecap Manis',
                  variant: null,
                  sizeValue: 520,
                  sizeUnit: 'ml',
                  packCount: 1,
                  packLabel: 'Pouch',
                  form: null,
                  shelfPriceIdr: 20000,
                  memberPriceIdr: null,
                },
              ],
            },
          ],
        },
        [ID_1]
      ).ok
    ).toBe(false)

    // Harga Mulai unresolved (isMultiSizeBundle: true with 0 splits) is allowed!
    expect(
      sanitizeAndValidateCanonicalizationPayload(
        {
          items: [
            {
              ...validOne,
              sizeValue: null,
              sizeUnit: null,
              isMultiSizeBundle: true,
              suggestedSplitSkus: [],
              notes: 'harga_mulai_unresolved_variant',
            },
          ],
        },
        [ID_1]
      ).ok
    ).toBe(true)
  })
})
