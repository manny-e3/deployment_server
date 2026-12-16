-- AlterTable
ALTER TABLE `User` ADD COLUMN `githubId` VARCHAR(191) NULL,
    ADD COLUMN `githubUsername` VARCHAR(191) NULL,
    ADD COLUMN `githubTokenEnc` TEXT NULL;

-- CreateIndex
CREATE UNIQUE INDEX `User_githubId_key` ON `User`(`githubId`);
