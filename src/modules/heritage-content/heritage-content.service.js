import { AppError } from '../../errors/app-error.js';
import { HeritageSection } from '../../models/heritage-section.model.js';
import {
  latestImagesByField,
  replaceImagesByField,
  uploadHomeImages,
} from '../home-content/home-content.upload.js';
import { mergePortfolioContent } from '../portfolio-content/portfolio-content.utils.js';

// Sustainability images are listed in content.images. Any stored image whose
// field is no longer listed there has been deleted by the admin.

function pruneUnlistedImages(sectionName, content, images = []) {
  if (sectionName === 'sustainability') {
    const listed = new Set(
      (Array.isArray(content?.images) ? content.images : []).map((item) => item?.field),
    );
    return images.filter((image) => listed.has(image.field));
  }

  if (sectionName === 'mission-guides') {
    const listed = new Set(
      (Array.isArray(content?.people) ? content.people : []).map((p) => p?.imageField),
    );
    listed.add(content?.iconField || 'decorativeIcon');
    return images.filter((image) => listed.has(image.field));
  }

  if (sectionName === 'awards') {
    const listed = new Set(
      (Array.isArray(content?.awards) ? content.awards : []).map((a) => a?.imageField),
    );
    listed.add(content?.iconField || 'decorativeIcon');
    return images.filter((image) => listed.has(image.field));
  }

  return images;
}

// function serializeSection(section) {
//   return {
//     id: section._id.toString(),
//     section: section.section,
//     content: section.content,
//     images: latestImagesByField(section.images),
//     createdAt: section.createdAt,
//     updatedAt: section.updatedAt,
//   };
// }

function serializeSection(section) {
  const images = pruneUnlistedImages(
    section.section,
    section.content,
    latestImagesByField(section.images),
  );

  return {
    id: section._id.toString(),
    section: section.section,
    content: section.content,
    images,
    createdAt: section.createdAt,
    updatedAt: section.updatedAt,
  };
}

export async function listHeritageSections() {
  const sections = await HeritageSection.find().sort({ section: 1 }).lean();
  return sections.map(serializeSection);
}

export async function getHeritageSection(sectionName) {
  const section = await HeritageSection.findOne({ section: sectionName }).lean();
  if (!section) {
    throw new AppError(`The heritage section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'HERITAGE_SECTION_NOT_FOUND',
    });
  }
  return serializeSection(section);
}

export async function saveHeritageSection(sectionName, content, files, isCreate) {
  const currentSection = !isCreate
    ? await HeritageSection.findOne({ section: sectionName }).select('content images').lean()
    : null;
  if (!isCreate && !currentSection) {
    throw new AppError(`The heritage section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'HERITAGE_SECTION_NOT_FOUND',
    });
  }

  const savedContent = isCreate ? content : mergePortfolioContent(currentSection.content, content);
  // const images = await uploadHomeImages(sectionName, files, 'heritage');
  // const updatedImages = replaceImagesByField(currentSection?.images, images);
  // const section = isCreate
  //   ? await HeritageSection.create({ section: sectionName, content: savedContent, images })
  //   : await HeritageSection.findOneAndUpdate(
  //       { section: sectionName },
  //       images.length
  //         ? { $set: { content: savedContent, images: updatedImages } }
  //         : { $set: { content: savedContent } },
  //       { new: true, runValidators: true },
  //     );

  const images = await uploadHomeImages(sectionName, files, 'heritage');
  const updatedImages = pruneUnlistedImages(
    sectionName,
    savedContent,
    replaceImagesByField(currentSection?.images, images),
  );

  const section = isCreate
    ? await HeritageSection.create({
        section: sectionName,
        content: savedContent,
        images: pruneUnlistedImages(sectionName, savedContent, images),
      })
    : await HeritageSection.findOneAndUpdate(
        { section: sectionName },
        { $set: { content: savedContent, images: updatedImages } },
        { new: true, runValidators: true },
      );

  if (!section) {
    throw new AppError(`The heritage section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'HERITAGE_SECTION_NOT_FOUND',
    });
  }
  return serializeSection(section);
}

export async function deleteHeritageSection(sectionName) {
  const section = await HeritageSection.findOneAndDelete({ section: sectionName });
  if (!section) {
    throw new AppError(`The heritage section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'HERITAGE_SECTION_NOT_FOUND',
    });
  }
}
