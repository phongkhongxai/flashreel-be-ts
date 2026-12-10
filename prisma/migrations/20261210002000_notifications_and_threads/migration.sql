-- AlterTable
ALTER TABLE `video_comments` ADD COLUMN `client_mutation_id` VARCHAR(36) NULL,
    ADD COLUMN `mentions` JSON NULL,
    ADD COLUMN `mutation_hash` CHAR(64) NULL,
    ADD COLUMN `parent_comment_id` VARCHAR(36) NULL,
    ADD COLUMN `reply_to_comment_id` VARCHAR(36) NULL;

-- CreateTable
CREATE TABLE `comment_likes` (
    `comment_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,

    PRIMARY KEY (`comment_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `notifications` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `recipient_id` VARCHAR(36) NOT NULL,
    `actor_id` VARCHAR(36) NULL,
    `kind` VARCHAR(24) NOT NULL,
    `category` VARCHAR(16) NOT NULL,
    `dedup_key` VARCHAR(160) NOT NULL,
    `video_id` VARCHAR(36) NULL,
    `comment_id` VARCHAR(36) NULL,
    `conversation_id` VARCHAR(36) NULL,
    `content` VARCHAR(500) NULL,
    `read_at` DATETIME(6) NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    `pending` BOOLEAN NOT NULL DEFAULT true,

    INDEX `notifications_recipient_id_category_id_idx`(`recipient_id`, `category`, `id`),
    INDEX `notifications_recipient_id_id_idx`(`recipient_id`, `id`),
    INDEX `notifications_pending_id_idx`(`pending`, `id`),
    UNIQUE INDEX `uq_notification_recipient_event`(`recipient_id`, `dedup_key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `notification_campaigns` (
    `id` VARCHAR(36) NOT NULL,
    `admin_id` VARCHAR(36) NOT NULL,
    `recipient_id` VARCHAR(36) NULL,
    `content` VARCHAR(500) NOT NULL,
    `cursor` VARCHAR(36) NULL,
    `delivered` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    `completed_at` DATETIME(6) NULL,

    INDEX `notification_campaigns_completed_at_created_at_idx`(`completed_at`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `idx_comment_thread` ON `video_comments`(`video_id`, `parent_comment_id`, `created_at`, `id`);

-- CreateIndex
CREATE UNIQUE INDEX `uq_comment_mutation` ON `video_comments`(`author_id`, `client_mutation_id`);

