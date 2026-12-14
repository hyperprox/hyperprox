-- Search Console numbers for sites: one row per site, day, dimension and key, and per-site state. Additive only.
CREATE TABLE "SiteSearchRow" (
    "siteId" TEXT NOT NULL,
    "day" TIMESTAMP(3) NOT NULL,
    "dim" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    CONSTRAINT "SiteSearchRow_pkey" PRIMARY KEY ("siteId","dim","day","key")
);
CREATE INDEX "SiteSearchRow_day_idx" ON "SiteSearchRow"("day");

CREATE TABLE "SiteSearchState" (
    "siteId" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SiteSearchState_pkey" PRIMARY KEY ("siteId")
);
