import { AppError } from '../../errors/app-error.js';
import { AboutSection } from '../../models/about-section.model.js';
import {
  latestImagesByField,
  replaceImagesByField,
  uploadHomeImages,
} from '../home-content/home-content.upload.js';
import { mergePortfolioContent } from '../portfolio-content/portfolio-content.utils.js';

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

export async function listAboutSections() {
  const sections = await AboutSection.find().sort({ section: 1 }).lean();
  return sections.map(serializeSection);
}

export async function getAboutSection(sectionName) {
  const section = await AboutSection.findOne({ section: sectionName }).lean();

  if (!section) {
    throw new AppError(`The about section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'ABOUT_SECTION_NOT_FOUND',
    });
  }

  return serializeSection(section);
}

export async function saveAboutSection(sectionName, content, files, isCreate) {
  const currentSection = !isCreate
    ? await AboutSection.findOne({ section: sectionName }).select('content images').lean()
    : null;
  if (!isCreate && !currentSection) {
    throw new AppError(`The about section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'ABOUT_SECTION_NOT_FOUND',
    });
  }

  const savedContent = isCreate ? content : mergePortfolioContent(currentSection.content, content);
  const images = await uploadHomeImages(sectionName, files, 'about');
  const updatedImages = pruneUnlistedImages(
    sectionName,
    savedContent,
    replaceImagesByField(currentSection?.images, images),
  );
  const section = isCreate
    ? await AboutSection.create({
        section: sectionName,
        content: savedContent,
        images: updatedImages,
      })
    : await AboutSection.findOneAndUpdate(
        { section: sectionName },
        { $set: { content: savedContent, images: updatedImages } },
        { new: true, runValidators: true },
      );

  if (!section) {
    throw new AppError(`The about section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'ABOUT_SECTION_NOT_FOUND',
    });
  }

  return serializeSection(section);
}

export async function deleteAboutSection(sectionName) {
  const section = await AboutSection.findOneAndDelete({ section: sectionName });

  if (!section) {
    throw new AppError(`The about section "${sectionName}" was not found.`, {
      statusCode: 404,
      code: 'ABOUT_SECTION_NOT_FOUND',
    });
  }
}

function pruneUnlistedImages(sectionName, content, images = []) {
  if (sectionName !== 'milestones') return images;
  const listed = new Set(
    (Array.isArray(content?.milestones) ? content.milestones : []).map((m) => m?.imageField),
  );
  return images.filter((image) => listed.has(image.field));
}
