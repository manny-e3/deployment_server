-- AlterTable
ALTER TABLE `Project` ADD COLUMN `deployKeyEnc` TEXT NULL,
    ADD COLUMN `deployKeyPublic` VARCHAR(1000) NULL,
    ADD COLUMN `deployKeyFingerprint` VARCHAR(100) NULL,
    ADD COLUMN `deployKeyAddedAt` DATETIME(3) NULL;
