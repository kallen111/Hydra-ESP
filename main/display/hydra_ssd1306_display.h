/**
 * @file hydra_ssd1306_display.h
 * @author SameerAlSahab (sameeralsahab54@gmail.com)
 * @date 8-5-2026
 * @copyright Copyright (c) 2026
 *
 * @brief Hydra Attack timeout or logging via SSD1306 display for user interface (optional)
 *
 * All u8g2 fonts: https://github.com/olikraus/u8g2/wiki/fntlistall
 */


#ifndef HYDRA_LCD_DISPLAY_H
#define HYDRA_LCD_DISPLAY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define I2C_SDA_GPIO    21
#define I2C_SCL_GPIO    22
#define SSD1306_I2C_ADDR 0x3C

// u8g2 display width/height (SSD1306 128x64)
#define OLED_WIDTH  128
#define OLED_HEIGHT 64

#define OLED_ANIM_PATH     "/spiffs/oled.anim"
#define OLED_ANIM_TMP_PATH "/spiffs/oled.anim.tmp"

typedef enum {
    OLED_HEAD  = 0,
    OLED_LINE1 = 1,
    OLED_LINE2 = 2,
} oled_row_t;

typedef enum {
    OLED_GIF_OFF         = 0, /**< HUD only */
    OLED_GIF_BOOT        = 1, /**< Play custom GIF on boot, then HUD */
    OLED_GIF_SCREENSAVER = 2, /**< Play HUD, switch to GIF after 15s idle */
    OLED_GIF_STANDBY     = 3, /**< Play custom GIF whenever not attacking */
} oled_gif_mode_t;


void hydra_display_init(void);

/**
 * @brief Set an attack timeout for the countdown display.
 * @param timeout_sec Duration 
 */
void hydra_display_set_attack_timeout(int timeout_sec);

/**
 * @brief Show a temporary popup on the OLED and log to serial.
 * @param row        
 * @param timeout_sec 
 * @param fmt        
 */
void oled_log(oled_row_t row, int timeout_sec, const char *fmt, ...);

/**
 * @brief Clear all popup buffers and dismiss the active popup.
 */
void oled_log_clear(void);

/**
 * @brief Set and persist the OLED custom GIF playback mode.
 */
void hydra_display_set_gif_mode(oled_gif_mode_t mode);

/**
 * @brief Get the current OLED custom GIF playback mode.
 */
oled_gif_mode_t hydra_display_get_gif_mode(void);

/**
 * @brief Validate a temporary .anim file and atomically install it for OLED playback.
 * @return true if valid and installed, false otherwise (temp file is removed).
 */
bool hydra_display_install_anim(const char *tmp_path);

/**
 * @brief Remove any installed custom OLED animation.
 */
void hydra_display_delete_anim(void);

/**
 * @brief Query whether a valid custom .anim file is installed.
 */
void hydra_display_get_anim_info(bool *has_anim, uint16_t *frame_count, size_t *file_size);

#endif 
