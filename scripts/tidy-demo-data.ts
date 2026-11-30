/**
 * One-off for databases seeded before the demo clean-up (a fresh seed doesn't need it):
 *  - hides the "Condition demo — …" listings (status REMOVED, nothing is deleted)
 *  - crops the file name printed along the bottom of the polo photo
 * Safe to run again. Follow with: npx ts-node scripts/reindex-search.ts
 *
 * Usage: npx ts-node scripts/tidy-demo-data.ts
 */
import * as fs from "fs";
import * as path from "path";
import { PrismaClient } from "@prisma/client";

const envPath = path.join(__dirname, "..", ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    const k = line.slice(0, i);
    const v = line.slice(i + 1);
    if (!process.env[k]) process.env[k] = v;
  }
}

const prisma = new PrismaClient();
const CROP = "c_crop,g_north,w_832,h_1040";

async function main() {
  const hidden = await prisma.listing.updateMany({
    where: { title: { startsWith: "Condition demo — " }, status: "ACTIVE" },
    data: { status: "REMOVED" },
  });
  console.log(`Hidden demo listings: ${hidden.count}`);

  const photos = await prisma.listingImage.findMany({
    where: { url: { contains: "/seed/listings/men-tee-01" } },
  });
  let cropped = 0;
  for (const photo of photos) {
    if (photo.url.includes(CROP)) continue;
    await prisma.listingImage.update({
      where: { id: photo.id },
      data: { url: photo.url.replace("/upload/", `/upload/${CROP}/`) },
    });
    cropped += 1;
  }
  console.log(`Cropped photos: ${cropped}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
