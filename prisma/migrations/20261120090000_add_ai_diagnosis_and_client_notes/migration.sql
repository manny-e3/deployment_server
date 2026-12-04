-- AlterTable Deployment
ALTER TABLE `Deployment`
  ADD COLUMN `aiDiagnosis` JSON NULL,
  ADD COLUMN `clientNotes` TEXT NULL;

