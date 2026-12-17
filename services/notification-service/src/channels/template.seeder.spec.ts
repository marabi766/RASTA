import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { EmailTemplate } from './email-render';
import { contentHashOf } from './email-templates';
import { seedEmailTemplates, TemplateSeedConflictError } from './template.seeder';

const template: EmailTemplate = {
  key: 'test.reminder.email',
  version: 2,
  locale: 'fa-IR',
  subject: 'یادآوری',
  body: 'یادآوری برای {{assetId}}',
  variables: [{ name: 'assetId', format: 'TEXT' }],
};
const versionKey = {
  templateKey: template.key,
  channel: 'EMAIL',
  version: template.version,
  locale: template.locale,
};
const published = { contentHash: contentHashOf(template) };

function fixture() {
  const versions = {
    findUnique: jest.fn<Promise<typeof published | null>, [unknown]>(),
    create: jest.fn<Promise<unknown>, [unknown]>(),
  };
  const prisma = {
    notificationTemplate: { upsert: jest.fn().mockResolvedValue({}) },
    notificationTemplateVersion: versions,
  } as unknown as ExtendedPrismaClient;
  const duplicate = Object.assign(new Error('duplicate version'), { code: 'P2002' });
  return { ...versions, duplicate, seed: () => seedEmailTemplates(prisma, [template]) };
}

describe('seedEmailTemplates', () => {
  it('counts only the successful insert as published', async () => {
    const { findUnique, create, seed } = fixture();
    findUnique.mockResolvedValueOnce(null);
    create.mockResolvedValueOnce(published);

    await expect(seed()).resolves.toEqual({ published: 1, unchanged: 0 });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ...versionKey, ...published }),
    });
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('leaves an identical published version untouched', async () => {
    const { findUnique, create, seed } = fixture();
    findUnique.mockResolvedValueOnce(published);

    await expect(seed()).resolves.toEqual({ published: 0, unchanged: 1 });
    expect(create).not.toHaveBeenCalled();
  });

  it('counts an identical concurrent publication as unchanged after reading the exact winner', async () => {
    const { findUnique, create, duplicate, seed } = fixture();
    findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(published);
    create.mockRejectedValueOnce(duplicate);

    await expect(seed()).resolves.toEqual({ published: 0, unchanged: 1 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(findUnique).toHaveBeenLastCalledWith({
      where: { templateKey_channel_version_locale: versionKey },
      select: { contentHash: true },
    });
  });

  it('refuses startup when the concurrent winner published different content', async () => {
    const { findUnique, create, duplicate, seed } = fixture();
    findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      contentHash: contentHashOf({ ...template, body: 'متن دیگری برای {{assetId}}' }),
    });
    create.mockRejectedValueOnce(duplicate);

    await expect(seed()).rejects.toBeInstanceOf(TemplateSeedConflictError);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('preserves the unique error if there is no winning version', async () => {
    const { findUnique, create, duplicate, seed } = fixture();
    findUnique.mockResolvedValue(null);
    create.mockRejectedValueOnce(duplicate);

    await expect(seed()).rejects.toBe(duplicate);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('propagates unrelated insert failures without rereading', async () => {
    const { findUnique, create, seed } = fixture();
    const failure = Object.assign(new Error('foreign key violation'), { code: 'P2003' });
    findUnique.mockResolvedValueOnce(null);
    create.mockRejectedValueOnce(failure);

    await expect(seed()).rejects.toBe(failure);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('propagates a failed reread', async () => {
    const { findUnique, create, duplicate, seed } = fixture();
    const failure = new Error('read unavailable');
    findUnique.mockResolvedValueOnce(null).mockRejectedValueOnce(failure);
    create.mockRejectedValueOnce(duplicate);

    await expect(seed()).rejects.toBe(failure);
  });
});
