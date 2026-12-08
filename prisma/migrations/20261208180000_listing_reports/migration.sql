-- Reports no longer hide a listing: each one is recorded and the team decides.
ALTER TABLE "listings"
  ADD COLUMN "openReportCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastReportedAt" TIMESTAMP(3);

CREATE TABLE "listing_reports" (
  "id" TEXT NOT NULL,
  "listingId" TEXT NOT NULL,
  "reporterId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "listing_reports_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "listing_reports_listingId_reporterId_key" ON "listing_reports"("listingId", "reporterId");
CREATE INDEX "listings_status_openReportCount_idx" ON "listings"("status", "openReportCount");

ALTER TABLE "listing_reports"
  ADD CONSTRAINT "listing_reports_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "listings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "listing_reports_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
