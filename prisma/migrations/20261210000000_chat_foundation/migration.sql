-- CreateTable
CREATE TABLE `chat_conversations` (
    `id` VARCHAR(36) NOT NULL,
    `user_low_id` VARCHAR(36) NOT NULL,
    `user_high_id` VARCHAR(36) NOT NULL,
    `initiated_by_id` VARCHAR(36) NOT NULL,
    `status` ENUM('DRAFT', 'PENDING', 'ACCEPTED', 'REJECTED') NOT NULL DEFAULT 'DRAFT',
    `last_sequence` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    `updated_at` DATETIME(6) NOT NULL,

    INDEX `chat_conversations_user_low_id_updated_at_idx`(`user_low_id`, `updated_at`),
    INDEX `chat_conversations_user_high_id_updated_at_idx`(`user_high_id`, `updated_at`),
    UNIQUE INDEX `chat_conversations_user_low_id_user_high_id_key`(`user_low_id`, `user_high_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_members` (
    `conversation_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `last_read_seq` INTEGER NOT NULL DEFAULT 0,
    `muted` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),

    INDEX `chat_members_user_id_idx`(`user_id`),
    PRIMARY KEY (`conversation_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_messages` (
    `id` VARCHAR(36) NOT NULL,
    `conversation_id` VARCHAR(36) NOT NULL,
    `sender_id` VARCHAR(36) NOT NULL,
    `client_message_id` VARCHAR(36) NOT NULL,
    `sequence` INTEGER NOT NULL,
    `type` ENUM('TEXT', 'REEL', 'IMAGE', 'VIDEO') NOT NULL,
    `content` VARCHAR(2000) NULL,
    `video_id` VARCHAR(36) NULL,
    `attachment_id` VARCHAR(36) NULL,
    `reply_to_id` VARCHAR(36) NULL,
    `revoked_at` DATETIME(6) NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    `payload_hash` CHAR(64) NOT NULL,
    `is_request` BOOLEAN NOT NULL DEFAULT false,

    INDEX `chat_messages_conversation_id_created_at_idx`(`conversation_id`, `created_at`),
    INDEX `chat_messages_sender_id_is_request_created_at_idx`(`sender_id`, `is_request`, `created_at`),
    UNIQUE INDEX `chat_messages_sender_id_client_message_id_key`(`sender_id`, `client_message_id`),
    UNIQUE INDEX `chat_messages_conversation_id_sequence_key`(`conversation_id`, `sequence`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_hidden_messages` (
    `message_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,

    PRIMARY KEY (`message_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_reactions` (
    `message_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `emoji` VARCHAR(32) NOT NULL,
    `updated_at` DATETIME(6) NOT NULL,

    PRIMARY KEY (`message_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_settings` (
    `user_id` VARCHAR(36) NOT NULL,
    `privacy` ENUM('EVERYONE', 'MUTUAL_FOLLOWS', 'NOBODY') NOT NULL DEFAULT 'EVERYONE',

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_blocks` (
    `blocker_id` VARCHAR(36) NOT NULL,
    `blocked_id` VARCHAR(36) NOT NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),

    PRIMARY KEY (`blocker_id`, `blocked_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_events` (
    `id` BIGINT NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `conversation_id` VARCHAR(36) NOT NULL,
    `type` VARCHAR(50) NOT NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    `push_message_id` VARCHAR(36) NULL,
    `push_attempts` INTEGER NOT NULL DEFAULT 0,
    `push_after` DATETIME(6) NULL,

    INDEX `chat_events_created_at_idx`(`created_at`),
    INDEX `chat_events_push_after_idx`(`push_after`),
    PRIMARY KEY (`user_id`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_event_counters` (
    `user_id` VARCHAR(36) NOT NULL,
    `sequence` BIGINT NOT NULL DEFAULT 0,

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_attachments` (
    `id` VARCHAR(36) NOT NULL,
    `owner_id` VARCHAR(36) NOT NULL,
    `conversation_id` VARCHAR(36) NOT NULL,
    `storage_key` VARCHAR(1000) NOT NULL,
    `content_type` VARCHAR(100) NOT NULL,
    `size` INTEGER NOT NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),

    INDEX `chat_attachments_owner_id_created_at_idx`(`owner_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_push_devices` (
    `id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `kind` VARCHAR(20) NOT NULL,
    `endpoint` TEXT NOT NULL,
    `keys` JSON NULL,
    `endpoint_hash` CHAR(64) NOT NULL,
    `updated_at` DATETIME(6) NOT NULL,

    UNIQUE INDEX `chat_push_devices_endpoint_hash_key`(`endpoint_hash`),
    INDEX `chat_push_devices_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_push_deliveries` (
    `message_id` VARCHAR(36) NOT NULL,
    `device_id` VARCHAR(36) NOT NULL,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),

    INDEX `chat_push_deliveries_created_at_idx`(`created_at`),
    PRIMARY KEY (`message_id`, `device_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `chat_hidden_messages` ADD CONSTRAINT `chat_hidden_messages_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `chat_messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `chat_reactions` ADD CONSTRAINT `chat_reactions_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `chat_messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

