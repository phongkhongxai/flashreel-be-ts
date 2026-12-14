CREATE TABLE `video_hashtags` (
    `video_id` VARCHAR(36) NOT NULL,
    `name` VARCHAR(60) NOT NULL,
    PRIMARY KEY (`video_id`, `name`),
    INDEX `idx_video_hashtags_name` (`name`),
    CONSTRAINT `video_hashtags_video_id_fkey`
        FOREIGN KEY (`video_id`) REFERENCES `videos`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `video_hashtags` (`video_id`, `name`)
WITH RECURSIVE occurrences AS (
    SELECT 1 AS n
    UNION ALL
    SELECT n + 1 FROM occurrences WHERE n < 30
),
matches AS (
    SELECT v.id, REGEXP_SUBSTR(
        v.title,
        CONVERT(CONCAT('#[[:alnum:]_][[:alnum:]_', CHAR(92), 'p{M}]*') USING utf8mb4) COLLATE utf8mb4_unicode_ci,
        1, o.n
    ) AS hashtag
    FROM `videos` v
    JOIN occurrences o ON o.n <= CHAR_LENGTH(v.title) - CHAR_LENGTH(REPLACE(v.title, '#', ''))
    WHERE INSTR(v.title, '#') > 0
)
SELECT DISTINCT id, LOWER(SUBSTRING(hashtag, 2)) COLLATE utf8mb4_unicode_ci
FROM matches WHERE hashtag IS NOT NULL;
