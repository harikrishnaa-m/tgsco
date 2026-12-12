import { describe, expect, it } from 'vitest';

import {
  latestImagesByField,
  replaceImagesByField,
} from '../src/modules/home-content/home-content.upload.js';
import {
validateHeroOfficials,
validatePairedSectionImages,
} from '../src/modules/home-content/home-content.validation.js';

describe('content image record updates', () => {
  it('accepts four hero officials with stable image fields', () => {
    expect(() =>
      validateHeroOfficials(
        {
          officials: [
            { name: 'Minister 1', designation: 'Chief Minister', imageField: 'officials[0].image' },
            {
              name: 'Minister 2',
              designation: 'Deputy Chief Minister',
              imageField: 'officials[1].image',
            },
            { name: 'Minister 3', designation: 'Minister', imageField: 'officials[2].image' },
            {
              name: 'Guest',
              designation: 'Special Chief Guest',
              imageField: 'officials[3].image',
            },
          ],
        },
        [
          { fieldname: 'officials[0].image' },
          { fieldname: 'officials[1].image' },
          { fieldname: 'officials[2].image' },
          { fieldname: 'officials[3].image' },
        ],
        true,
      ),
    ).not.toThrow();
  });

  it('rejects hero officials without all four images on create', () => {
    expect(() =>
      validateHeroOfficials(
        {
          officials: [
            { name: 'Minister 1', designation: 'Chief Minister', imageField: 'officials[0].image' },
            {
              name: 'Minister 2',
              designation: 'Deputy Chief Minister',
              imageField: 'officials[1].image',
            },
            { name: 'Minister 3', designation: 'Minister', imageField: 'officials[2].image' },
            {
              name: 'Guest',
              designation: 'Special Chief Guest',
              imageField: 'officials[3].image',
            },
          ],
        },
        [{ fieldname: 'officials[0].image' }],
        true,
      ),
    ).toThrowError(expect.objectContaining({ code: 'HERO_OFFICIALS_REQUIRED' }));
  });

  it('allows replacing one image field in a partial section update', () => {
    expect(() =>
      validatePairedSectionImages(
        'techniques',
        { items: [{ name: 'Ikat', mainImage: 'old-main.jpg', borderImage: 'old-border.jpg' }] },
        [{ fieldname: 'items[0].mainImage' }],
        false,
      ),
    ).not.toThrow();
  });

  it('allows replacing one Chronicles image in a partial section update', () => {
    expect(() =>
      validatePairedSectionImages('chronicles-of-thread', {}, [{ fieldname: 'leftImage' }], false),
    ).not.toThrow();
  });

  it('keeps only the latest record per field when serializing', () => {
    const images = latestImagesByField([
      { field: 'cards[0].image', url: 'old-card-0.jpg' },
      { field: 'cards[1].image', url: 'card-1.jpg' },
      { field: 'cards[0].image', url: 'new-card-0.jpg' },
    ]);

    expect(images).toEqual([
      { field: 'cards[0].image', url: 'new-card-0.jpg' },
      { field: 'cards[1].image', url: 'card-1.jpg' },
    ]);
  });

  it('replaces uploaded fields while retaining other fields and removing legacy duplicates', () => {
    const images = replaceImagesByField(
      [
        { field: 'cards[0].image', url: 'old-card-0.jpg' },
        { field: 'cards[0].image', url: 'previous-card-0.jpg' },
        { field: 'cards[1].image', url: 'card-1.jpg' },
      ],
      [
        { field: 'cards[0].image', url: 'new-card-0.jpg' },
        { field: 'cards[0].image', url: 'latest-card-0.jpg' },
      ],
    );

    expect(images).toEqual([
      { field: 'cards[1].image', url: 'card-1.jpg' },
      { field: 'cards[0].image', url: 'latest-card-0.jpg' },
    ]);
  });
});
