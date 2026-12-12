import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';

export const sectionContentSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length > 0, 'Please provide section content.');
export const sectionContentPatchSchema = z.record(z.string(), z.unknown());

const requiredText = z.string().trim().min(1);

const chroniclesStatisticSchema = z
  .object({
    value: requiredText,
    label: requiredText,
  })
  .passthrough();
const chroniclesCtaSchema = z
  .object({
    label: requiredText,
    url: requiredText,
  })
  .passthrough();

const heroOfficialSchema = z
  .object({
    name: requiredText,
    designation: requiredText,
    imageField: requiredText,
  })
  .passthrough();

const heroOfficialsSchema = z.array(heroOfficialSchema).length(4);

export const heroSectionContentSchema = z
  .object({
    officials: heroOfficialsSchema.optional(),
  })
  .passthrough();

export const heroSectionPatchSchema = z
  .object({
    officials: heroOfficialsSchema.optional(),
  })
  .passthrough();

export const chroniclesSectionContentSchema = z
  .object({
    eyebrow: requiredText,
    title: requiredText,
    paragraphs: z.array(requiredText).length(2),
    statistic: chroniclesStatisticSchema,
    cta: chroniclesCtaSchema,
    closingQuote: requiredText,
    leftImageAlt: requiredText,
    rightImageAlt: requiredText,
  })
  .passthrough();

export const chroniclesSectionPatchSchema = chroniclesSectionContentSchema
  .extend({
    statistic: chroniclesStatisticSchema.partial().optional(),
    cta: chroniclesCtaSchema.partial().optional(),
  })
  .partial()
  .passthrough();

const PAIRED_IMAGE_SECTIONS = new Set(['techniques']);
const MAIN_IMAGE_SECTIONS = new Set(['featured-collections']);
const CHRONICLES_IMAGE_FIELDS = new Set(['leftImage', 'rightImage']);

export function validateHeroOfficials(content, files, requireImages) {
  if (content.officials === undefined) {
    return;
  }

  const expectedFields = content.officials.map((official, index) => `officials[${index}].image`);
  const invalidFields = content.officials
    .map((official, index) => ({ field: official.imageField, index }))
    .filter(({ field }, index) => field !== expectedFields[index])
    .map(({ field }) => field);
  const receivedFields = (files ?? []).map((file) => file.fieldname);
  const officialReceivedFields = receivedFields.filter((field) => field.startsWith('officials['));
  const duplicateFields = officialReceivedFields.filter(
    (field, index) => officialReceivedFields.indexOf(field) !== index,
  );
  const receivedInvalidFields = officialReceivedFields.filter(
    (field) => !expectedFields.includes(field),
  );
  const missingFields = requireImages
    ? expectedFields.filter((field) => !receivedFields.includes(field))
    : [];

  if (
    invalidFields.length ||
    receivedInvalidFields.length ||
    duplicateFields.length ||
    missingFields.length
  ) {
    throw new AppError(
      'The hero section requires exactly four officials with one image per official.',
      {
        statusCode: 400,
        code: 'HERO_OFFICIALS_REQUIRED',
        details: {
          missingFields,
          invalidFields: [...invalidFields, ...receivedInvalidFields],
          duplicateFields,
        },
      },
    );
  }
}

export function validatePairedSectionImages(section, content, files, requireImages) {
  files ??= [];

  if (section === 'chronicles-of-thread') {
    if (!requireImages && files.length === 0) {
      return;
    }

    const receivedFields = files.map((file) => file.fieldname);
    const duplicateFields = receivedFields.filter(
      (field, index) => receivedFields.indexOf(field) !== index,
    );
    const invalidFields = receivedFields.filter((field) => !CHRONICLES_IMAGE_FIELDS.has(field));
    const missingFields = requireImages
      ? [...CHRONICLES_IMAGE_FIELDS].filter((field) => !receivedFields.includes(field))
      : [];

    if (duplicateFields.length || invalidFields.length || missingFields.length) {
      throw new AppError(
        'The Chronicles of Thread section requires exactly one leftImage and one rightImage file.',
        {
          statusCode: 400,
          code: 'SECTION_IMAGES_REQUIRED',
          details: {
            missingFields,
            invalidFields,
            duplicateFields,
          },
        },
      );
    }

    return;
  }

  if (
    (!PAIRED_IMAGE_SECTIONS.has(section) && !MAIN_IMAGE_SECTIONS.has(section)) ||
    (!requireImages && files.length === 0)
  ) {
    return;
  }

  if (!Array.isArray(content.items) || content.items.length === 0) {
    throw new AppError('This section must contain a non-empty items array.', {
      statusCode: 400,
      code: 'INVALID_SECTION_ITEMS',
    });
  }

  const expectedFields = new Set();
  for (const [index] of content.items.entries()) {
    expectedFields.add(`items[${index}].mainImage`);
    if (PAIRED_IMAGE_SECTIONS.has(section)) {
      expectedFields.add(`items[${index}].borderImage`);
    }
  }

  const receivedFields = files.map((file) => file.fieldname);
  const allowedFields = new Set([...expectedFields, 'backgroundImage']);
  const duplicateFields = receivedFields.filter(
    (field, index) => receivedFields.indexOf(field) !== index,
  );
  const invalidFields = receivedFields.filter((field) => !allowedFields.has(field));
  const missingFields = requireImages
    ? [...expectedFields].filter((field) => !receivedFields.includes(field))
    : [];

  if (duplicateFields.length || invalidFields.length || missingFields.length) {
    throw new AppError(
      PAIRED_IMAGE_SECTIONS.has(section)
        ? 'Each item must include exactly one mainImage and one borderImage file.'
        : 'Each item must include exactly one mainImage file. borderImage is optional.',
      {
        statusCode: 400,
        code: 'PAIRED_IMAGES_REQUIRED',
        details: {
          missingFields,
          invalidFields,
          duplicateFields,
        },
      },
    );
  }
}
