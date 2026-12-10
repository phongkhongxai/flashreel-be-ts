CREATE TABLE `sounds` (
    `id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(100) NOT NULL,
    `object_key` VARCHAR(160) NOT NULL,
    `duration_seconds` DOUBLE NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX `sounds_enabled_created_at_id_idx`(`enabled`, `created_at`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `videos` ADD COLUMN `sound_id` VARCHAR(36) NULL,
    ADD COLUMN `original_volume` INTEGER NULL,
    ADD COLUMN `music_volume` INTEGER NULL;

ALTER TABLE `videos` ADD CONSTRAINT `videos_sound_id_fkey`
    FOREIGN KEY (`sound_id`) REFERENCES `sounds`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
