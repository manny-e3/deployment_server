-- CreateTable
CREATE TABLE `Subscription` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `provider` VARCHAR(32) NOT NULL DEFAULT 'paystack',
    `plan` ENUM('FREE', 'TRIAL', 'PRO', 'ENTERPRISE') NOT NULL,
    `status` ENUM('ACTIVE', 'NON_RENEWING', 'PAST_DUE', 'CANCELLED') NOT NULL DEFAULT 'ACTIVE',
    `amount` INTEGER NOT NULL,
    `currency` VARCHAR(3) NOT NULL,
    `interval` VARCHAR(16) NOT NULL,
    `customerCode` VARCHAR(64) NULL,
    `customerEmail` VARCHAR(191) NULL,
    `subscriptionCode` VARCHAR(64) NULL,
    `emailToken` VARCHAR(64) NULL,
    `currentPeriodEnd` DATETIME(3) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Subscription_organizationId_key`(`organizationId`),
    UNIQUE INDEX `Subscription_subscriptionCode_key`(`subscriptionCode`),
    INDEX `Subscription_status_idx`(`status`),
    INDEX `Subscription_customerCode_idx`(`customerCode`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Payment` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `provider` VARCHAR(32) NOT NULL DEFAULT 'paystack',
    `reference` VARCHAR(100) NOT NULL,
    `amount` INTEGER NOT NULL,
    `currency` VARCHAR(3) NOT NULL,
    `status` ENUM('SUCCESS', 'FAILED') NOT NULL,
    `plan` ENUM('FREE', 'TRIAL', 'PRO', 'ENTERPRISE') NULL,
    `channel` VARCHAR(32) NULL,
    `paidAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `Payment_reference_key`(`reference`),
    INDEX `Payment_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    INDEX `Payment_paidAt_idx`(`paidAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `BillingEvent` (
    `id` VARCHAR(191) NOT NULL,
    `provider` VARCHAR(32) NOT NULL,
    `eventKey` VARCHAR(191) NOT NULL,
    `type` VARCHAR(64) NOT NULL,
    `organizationId` VARCHAR(191) NULL,
    `error` TEXT NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `BillingEvent_eventKey_key`(`eventKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SupportSession` (
    `id` VARCHAR(191) NOT NULL,
    `staffId` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `tokenHash` VARCHAR(64) NOT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `endedAt` DATETIME(3) NULL,

    UNIQUE INDEX `SupportSession_tokenHash_key`(`tokenHash`),
    INDEX `SupportSession_organizationId_startedAt_idx`(`organizationId`, `startedAt`),
    INDEX `SupportSession_staffId_startedAt_idx`(`staffId`, `startedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Subscription` ADD CONSTRAINT `Subscription_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Payment` ADD CONSTRAINT `Payment_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SupportSession` ADD CONSTRAINT `SupportSession_staffId_fkey` FOREIGN KEY (`staffId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SupportSession` ADD CONSTRAINT `SupportSession_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

