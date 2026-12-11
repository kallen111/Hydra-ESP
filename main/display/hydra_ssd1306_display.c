/**
 * @file hydra_ssd1306_display.c
 * @author SameerAlSahab (sameeralsahab54@gmail.com)
 * @date 8-5-2026
 * @copyright Copyright (c) 2026
 *
 * @brief Hydra Tactical OLED HUD & custom animated GIF player (SSD1306 128x64 I2C)
 */

#include "hydra_ssd1306_display.h"
#include "attack.h"
#include "hydra_logo.h"

#include "esp_wifi.h"
#include "esp_log.h"
#include "esp_err.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "nvs.h"
#include "driver/i2c.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"

#include "u8g2.h"
#include "u8g2_esp32_hal.h"

#include <string.h>
#include <stdio.h>
#include <stdarg.h>
#include <stdbool.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *TAG = "hydra_display";

#define ANIM_MAGIC          "HYDR"
#define ANIM_VERSION        1
#define ANIM_FRAME_BYTES    ((OLED_WIDTH * OLED_HEIGHT) / 8) /* 1024 bytes */
#define ANIM_MAX_FRAMES     240
#define ANIM_RAM_CACHE_MAX  49152
#define HUD_TICK_MS         100
#define SCREENSAVER_IDLE_MS 15000

typedef struct __attribute__((packed)) {
    char     magic[4];
    uint8_t  version;
    uint8_t  flags;
    uint16_t width;
    uint16_t height;
    uint16_t frame_count;
} anim_header_t;

static u8g2_t            u8g2;
static bool              display_enabled    = false;
static int               current_timeout    = 0;
static int64_t           attack_start_us    = 0;
static uint8_t           last_attack_state  = READY;

static TickType_t        popup_expire_ticks = 0;
static bool              is_popup_active    = false;

static char              oled_buf_head[32]  = "";
static char              oled_buf_line1[32] = "";
static char              oled_buf_line2[32] = "";

static const char *OLED_SLOT_TAG[3] = { "HEAD ", "LINE1", "LINE2" };

/* Custom animation state */
static SemaphoreHandle_t anim_mutex         = NULL;
static oled_gif_mode_t   gif_mode           = OLED_GIF_BOOT;
static bool              anim_available     = false;
static uint16_t          anim_frame_count   = 0;
static size_t            anim_file_size     = 0;
static FILE             *anim_fp            = NULL;
static uint8_t          *anim_ram_cache     = NULL;
static uint16_t          anim_cur_frame     = 0;
static uint8_t           anim_frame_buf[ANIM_FRAME_BYTES];

/* 16-step integer sin/cos table scaled by 128 for crisp radar sweep */
static const int16_t RADAR_COS[16] = {
    128, 118,  91,  49,   0, -49, -91, -118,
   -128,-118, -91, -49,   0,  49,  91,  118
};
static const int16_t RADAR_SIN[16] = {
      0,  49,  91, 118, 128, 118,  91,   49,
      0, -49, -91,-118,-128,-118, -91,  -49
};

static bool detect_ssd1306(void)
{
    i2c_config_t conf = {
        .mode             = I2C_MODE_MASTER,
        .sda_io_num       = I2C_SDA_GPIO,
        .scl_io_num       = I2C_SCL_GPIO,
        .sda_pullup_en    = GPIO_PULLUP_ENABLE,
        .scl_pullup_en    = GPIO_PULLUP_ENABLE,
        .master.clk_speed = 400000,
    };

    if (i2c_param_config(I2C_NUM_0, &conf) != ESP_OK) return false;
    if (i2c_driver_install(I2C_NUM_0, conf.mode, 0, 0, 0) != ESP_OK) return false;

    i2c_cmd_handle_t cmd = i2c_cmd_link_create();
    i2c_master_start(cmd);
    i2c_master_write_byte(cmd, (SSD1306_I2C_ADDR << 1) | I2C_MASTER_WRITE, true);
    i2c_master_stop(cmd);

    esp_err_t rc = i2c_master_cmd_begin(I2C_NUM_0, cmd, pdMS_TO_TICKS(50));

    i2c_cmd_link_delete(cmd);
    i2c_driver_delete(I2C_NUM_0);

    return (rc == ESP_OK);
}

static void load_gif_mode_nvs(void)
{
    nvs_handle_t nvs;
    if (nvs_open("storage", NVS_READONLY, &nvs) == ESP_OK) {
        uint8_t val = (uint8_t)OLED_GIF_BOOT;
        if (nvs_get_u8(nvs, "oled_mode", &val) == ESP_OK && val <= OLED_GIF_STANDBY) {
            gif_mode = (oled_gif_mode_t)val;
        }
        nvs_close(nvs);
    }
}

static void save_gif_mode_nvs(oled_gif_mode_t mode)
{
    nvs_handle_t nvs;
    if (nvs_open("storage", NVS_READWRITE, &nvs) == ESP_OK) {
        nvs_set_u8(nvs, "oled_mode", (uint8_t)mode);
        nvs_commit(nvs);
        nvs_close(nvs);
    }
}

static bool validate_anim_file(const char *path, uint16_t *out_frames, size_t *out_size)
{
    struct stat st;
    if (stat(path, &st) != 0 || st.st_size < (off_t)sizeof(anim_header_t)) {
        return false;
    }

    FILE *f = fopen(path, "rb");
    if (!f) return false;

    anim_header_t hdr;
    bool ok = (fread(&hdr, 1, sizeof(hdr), f) == sizeof(hdr)) &&
              (memcmp(hdr.magic, ANIM_MAGIC, 4) == 0) &&
              (hdr.version == ANIM_VERSION) &&
              (hdr.width == OLED_WIDTH) &&
              (hdr.height == OLED_HEIGHT) &&
              (hdr.frame_count > 0 && hdr.frame_count <= ANIM_MAX_FRAMES);

    if (ok) {
        size_t expected = sizeof(anim_header_t) +
                          (size_t)hdr.frame_count * (sizeof(uint16_t) + ANIM_FRAME_BYTES);
        if ((size_t)st.st_size != expected) {
            ok = false;
        } else {
            if (out_frames) *out_frames = hdr.frame_count;
            if (out_size)   *out_size   = (size_t)st.st_size;
        }
    }

    fclose(f);
    return ok;
}

static void close_anim_locked(void)
{
    if (anim_fp) {
        fclose(anim_fp);
        anim_fp = NULL;
    }
    if (anim_ram_cache) {
        free(anim_ram_cache);
        anim_ram_cache = NULL;
    }
    anim_cur_frame = 0;
}

static void probe_anim_locked(void)
{
    close_anim_locked();
    uint16_t frames = 0;
    size_t   fsize  = 0;
    if (validate_anim_file(OLED_ANIM_PATH, &frames, &fsize)) {
        anim_available   = true;
        anim_frame_count = frames;
        anim_file_size   = fsize;
        if (fsize > sizeof(anim_header_t) && fsize <= ANIM_RAM_CACHE_MAX) {
            size_t payload_sz = fsize - sizeof(anim_header_t);
            uint8_t *buf = malloc(payload_sz);
            if (buf) {
                FILE *f = fopen(OLED_ANIM_PATH, "rb");
                if (f) {
                    fseek(f, sizeof(anim_header_t), SEEK_SET);
                    if (fread(buf, 1, payload_sz, f) == payload_sz) {
                        anim_ram_cache = buf;
                    } else {
                        free(buf);
                    }
                    fclose(f);
                } else {
                    free(buf);
                }
            }
        }
    } else {
        anim_available   = false;
        anim_frame_count = 0;
        anim_file_size   = 0;
    }
}

/* Read next frame from RAM cache or /spiffs/oled.anim. Returns delay_ms (0 if unavailable). */
static uint16_t step_anim_frame(void)
{
    uint16_t delay_ms = 0;
    if (!anim_mutex || xSemaphoreTake(anim_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return 0;
    }

    if (!anim_available || anim_frame_count == 0) {
        xSemaphoreGive(anim_mutex);
        return 0;
    }

    uint16_t raw_delay = 100;

    if (anim_ram_cache) {
        if (anim_cur_frame >= anim_frame_count) {
            anim_cur_frame = 0;
        }
        size_t off = (size_t)anim_cur_frame * (sizeof(uint16_t) + ANIM_FRAME_BYTES);
        memcpy(&raw_delay, anim_ram_cache + off, sizeof(uint16_t));
        memcpy(anim_frame_buf, anim_ram_cache + off + sizeof(uint16_t), ANIM_FRAME_BYTES);
    } else {
        if (!anim_fp) {
            anim_fp = fopen(OLED_ANIM_PATH, "rb");
            if (!anim_fp) {
                anim_available = false;
                xSemaphoreGive(anim_mutex);
                return 0;
            }
            fseek(anim_fp, sizeof(anim_header_t), SEEK_SET);
            anim_cur_frame = 0;
        }

        if (anim_cur_frame >= anim_frame_count) {
            fseek(anim_fp, sizeof(anim_header_t), SEEK_SET);
            anim_cur_frame = 0;
        }

        if (fread(&raw_delay, 1, sizeof(raw_delay), anim_fp) != sizeof(raw_delay) ||
            fread(anim_frame_buf, 1, ANIM_FRAME_BYTES, anim_fp) != ANIM_FRAME_BYTES) {
            /* Rewind once on read error */
            fseek(anim_fp, sizeof(anim_header_t), SEEK_SET);
            anim_cur_frame = 0;
            if (fread(&raw_delay, 1, sizeof(raw_delay), anim_fp) != sizeof(raw_delay) ||
                fread(anim_frame_buf, 1, ANIM_FRAME_BYTES, anim_fp) != ANIM_FRAME_BYTES) {
                close_anim_locked();
                xSemaphoreGive(anim_mutex);
                return 0;
            }
        }
    }

    anim_cur_frame++;
    if (raw_delay < 16)   raw_delay = 16;
    if (raw_delay > 2000) raw_delay = 2000;
    delay_ms = raw_delay;

    xSemaphoreGive(anim_mutex);
    return delay_ms;
}

static void draw_centered(const u8g2_uint_t y, const char *str)
{
    u8g2_uint_t w = u8g2_GetStrWidth(&u8g2, str);
    int x = ((int)OLED_WIDTH - (int)w) / 2;
    if (x < 0) x = 0;
    u8g2_DrawStr(&u8g2, (u8g2_uint_t)x, y, str);
}

static void draw_status_bar(const char *left_label, const char *right_label)
{
    u8g2_DrawBox(&u8g2, 0, 0, OLED_WIDTH, 12);
    u8g2_SetDrawColor(&u8g2, 0);
    u8g2_SetFont(&u8g2, u8g2_font_5x7_mr);

    char left_buf[18];
    snprintf(left_buf, sizeof(left_buf), "%.16s", left_label ? left_label : "HYDRA");
    u8g2_DrawStr(&u8g2, 3, 9, left_buf);

    if (right_label && right_label[0]) {
        u8g2_uint_t rw = u8g2_GetStrWidth(&u8g2, right_label);
        u8g2_DrawStr(&u8g2, OLED_WIDTH - rw - 3, 9, right_label);
    }

    u8g2_SetDrawColor(&u8g2, 1);
}

static void draw_radar(int cx, int cy, int r, uint32_t frame, bool has_target)
{
    u8g2_DrawCircle(&u8g2, cx, cy, r, U8G2_DRAW_ALL);
    u8g2_DrawCircle(&u8g2, cx, cy, r / 2, U8G2_DRAW_ALL);
    u8g2_DrawHLine(&u8g2, cx - r, cy, r * 2 + 1);
    u8g2_DrawVLine(&u8g2, cx, cy - r, r * 2 + 1);

    uint32_t idx = frame % 16;
    int ex = cx + ((r * RADAR_COS[idx]) / 128);
    int ey = cy + ((r * RADAR_SIN[idx]) / 128);
    u8g2_DrawLine(&u8g2, cx, cy, ex, ey);

    if (has_target && (frame % 4) < 3) {
        u8g2_DrawDisc(&u8g2, cx + r / 3, cy - r / 3, 2, U8G2_DRAW_ALL);
    }
}

static const char *get_attack_name(uint8_t type)
{
    switch (type) {
        case ATTACK_TYPE_PASSIVE:     return "PASSIVE CAP";
        case ATTACK_TYPE_HANDSHAKE:   return "WPA HANDSHAKE";
        case ATTACK_TYPE_PMKID:       return "PMKID CAP";
        case ATTACK_TYPE_DOS:         return "DEAUTH";
        case ATTACK_TYPE_BEACON_SPAM: return "BEACON SPAM";
        case ATTACK_TYPE_PROBE:       return "PROBE FLOOD";
        case ATTACK_TYPE_EVIL_TWIN:   return "EVIL TWIN";
        case ATTACK_TYPE_BT_SPAM:     return "BLE SPAM";
        case ATTACK_TYPE_CLONE:       return "AP CLONE";
        case ATTACK_TYPE_BT_PAYLOAD:  return "BT PAYLOAD";
        default:                      return "ATTACK";
    }
}

static void format_uptime(char *out, size_t len, int64_t sec)
{
    int h = (int)(sec / 3600);
    int m = (int)((sec % 3600) / 60);
    int s = (int)(sec % 60);
    if (h > 0) {
        snprintf(out, len, "%02d:%02d:%02d", h, m, s);
    } else {
        snprintf(out, len, "%02d:%02d", m, s);
    }
}

static void draw_standby_hud(uint32_t frame, int sta_count, const char *ssid)
{
    char right_badge[16];
    snprintf(right_badge, sizeof(right_badge), "%d STA", sta_count);
    draw_status_bar(ssid[0] ? ssid : "HYDRA-ESP", right_badge);

    /* Left tactical info column */
    u8g2_SetFont(&u8g2, u8g2_font_helvB08_tr);
    if (sta_count > 0) {
        if ((frame % 6) < 4) {
            u8g2_DrawDisc(&u8g2, 7, 22, 2, U8G2_DRAW_ALL);
        } else {
            u8g2_DrawCircle(&u8g2, 7, 22, 2, U8G2_DRAW_ALL);
        }
        u8g2_DrawStr(&u8g2, 13, 26, "ARMED");
    } else {
        u8g2_DrawCircle(&u8g2, 7, 22, 2, U8G2_DRAW_ALL);
        u8g2_DrawStr(&u8g2, 13, 26, "STANDBY");
    }

    u8g2_SetFont(&u8g2, u8g2_font_5x7_mr);
    u8g2_DrawHLine(&u8g2, 3, 29, 76);

    u8g2_DrawStr(&u8g2, 3, 39, "192.168.4.1");

    char buf[24];
    snprintf(buf, sizeof(buf), "LINK: %s", sta_count > 0 ? "ACTIVE" : "WAIT");
    u8g2_DrawStr(&u8g2, 3, 49, buf);

    char up_str[12];
    format_uptime(up_str, sizeof(up_str), esp_timer_get_time() / 1000000LL);
    snprintf(buf, sizeof(buf), "UP: %s", up_str);
    u8g2_DrawStr(&u8g2, 3, 59, buf);

    /* Vertical separator & radar */
    u8g2_DrawVLine(&u8g2, 82, 14, 48);
    draw_radar(105, 38, 19, frame, sta_count > 0);
}

static void draw_running_timeout_hud(const char *attack_name, uint32_t frame)
{
    static const char SPIN[4] = { '|', '/', '-', '\\' };
    char buf[32];

    int elapsed = (int)((esp_timer_get_time() - attack_start_us) / 1000000LL);
    if (elapsed < 0) elapsed = 0;
    if (elapsed > current_timeout) elapsed = current_timeout;

    int remaining = current_timeout - elapsed;
    int pct = (current_timeout > 0) ? (elapsed * 100) / current_timeout : 0;
    if (pct > 100) pct = 100;

    char spin_badge[8];
    snprintf(spin_badge, sizeof(spin_badge), "[%c]", SPIN[frame % 4]);
    draw_status_bar(attack_name, spin_badge);

    /* Big countdown */
    u8g2_SetFont(&u8g2, u8g2_font_logisoso16_tr);
    if (remaining >= 60) {
        snprintf(buf, sizeof(buf), "%02d:%02d", remaining / 60, remaining % 60);
    } else {
        snprintf(buf, sizeof(buf), "00:%02d", remaining);
    }
    u8g2_DrawStr(&u8g2, 6, 37, buf);

    /* Percentage badge on right */
    u8g2_SetFont(&u8g2, u8g2_font_profont12_mr);
    snprintf(buf, sizeof(buf), "%3d%%", pct);
    u8g2_DrawStr(&u8g2, 92, 34, buf);

    /* Progress bar with quarter tick marks */
    const int bar_x = 4, bar_y = 43, bar_w = 120, bar_h = 8;
    int filled = (current_timeout > 0) ? (elapsed * (bar_w - 2)) / current_timeout : 0;
    if (filled > bar_w - 2) filled = bar_w - 2;

    u8g2_DrawFrame(&u8g2, bar_x, bar_y, bar_w, bar_h);
    if (filled > 0) {
        u8g2_DrawBox(&u8g2, bar_x + 1, bar_y + 1, filled, bar_h - 2);
    }
    u8g2_DrawVLine(&u8g2, bar_x + bar_w / 4,     bar_y - 2, 2);
    u8g2_DrawVLine(&u8g2, bar_x + bar_w / 2,     bar_y - 2, 2);
    u8g2_DrawVLine(&u8g2, bar_x + (3 * bar_w) / 4, bar_y - 2, 2);

    /* Footer */
    u8g2_SetFont(&u8g2, u8g2_font_5x7_mr);
    snprintf(buf, sizeof(buf), "%02d:%02d / %02d:%02d",
             elapsed / 60, elapsed % 60,
             current_timeout / 60, current_timeout % 60);
    draw_centered(62, buf);
}

static void draw_running_infinite_hud(const char *attack_name, uint32_t frame)
{
    static const char SPIN[4] = { '|', '/', '-', '\\' };
    char buf[32];

    char spin_badge[8];
    snprintf(spin_badge, sizeof(spin_badge), "[%c]", SPIN[frame % 4]);
    draw_status_bar(attack_name, spin_badge);

    u8g2_SetFont(&u8g2, u8g2_font_profont12_mr);
    draw_centered(28, "ACTIVE - NO LIMIT");

    int elapsed = (int)((esp_timer_get_time() - attack_start_us) / 1000000LL);
    if (elapsed < 0) elapsed = 0;
    snprintf(buf, sizeof(buf), "ELAPSED %02d:%02d", elapsed / 60, elapsed % 60);
    u8g2_SetFont(&u8g2, u8g2_font_5x7_mr);
    draw_centered(40, buf);

    /* Bouncing scanner bar */
    const int bar_x = 4, bar_y = 45, bar_w = 120, seg_w = 24;
    int travel = bar_w - seg_w - 2;
    int step = (int)(frame % 20);
    int pos = (step <= 10) ? (step * travel) / 10 : ((20 - step) * travel) / 10;
    u8g2_DrawFrame(&u8g2, bar_x, bar_y, bar_w, 6);
    u8g2_DrawBox(&u8g2, bar_x + 1 + pos, bar_y + 1, seg_w, 4);

    draw_centered(62, "POWER CYCLE TO STOP");
}

static void draw_popup(void)
{
    u8g2_DrawFrame(&u8g2, 2, 2, OLED_WIDTH - 4, OLED_HEIGHT - 4);
    u8g2_DrawBox(&u8g2, 2, 2, OLED_WIDTH - 4, 13);
    u8g2_SetDrawColor(&u8g2, 0);
    u8g2_SetFont(&u8g2, u8g2_font_helvB08_tr);
    draw_centered(12, oled_buf_head[0] ? oled_buf_head : "ALERT");
    u8g2_SetDrawColor(&u8g2, 1);

    u8g2_SetFont(&u8g2, u8g2_font_profont12_mr);
    if (oled_buf_line1[0]) {
        draw_centered(33, oled_buf_line1);
    }
    if (oled_buf_line2[0]) {
        draw_centered(49, oled_buf_line2);
    }
}

static void play_boot_sequence(void)
{
    /* Wait briefly for webserver_run() to mount SPIFFS */
    vTaskDelay(pdMS_TO_TICKS(250));

    if (xSemaphoreTake(anim_mutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        probe_anim_locked();
        xSemaphoreGive(anim_mutex);
    }

    if (gif_mode == OLED_GIF_BOOT && anim_available) {
        int64_t end_us = esp_timer_get_time() + 3500000LL;
        while (esp_timer_get_time() < end_us) {
            int64_t f_start = esp_timer_get_time();
            uint16_t d = step_anim_frame();
            if (d == 0) break;
            u8g2_ClearBuffer(&u8g2);
            u8g2_DrawXBM(&u8g2, 0, 0, OLED_WIDTH, OLED_HEIGHT, anim_frame_buf);
            u8g2_SendBuffer(&u8g2);
            int32_t spent_ms = (int32_t)((esp_timer_get_time() - f_start) / 1000LL);
            int32_t rem_ms = (int32_t)d - spent_ms;
            if (rem_ms < 10) rem_ms = 10;
            vTaskDelay(pdMS_TO_TICKS((uint32_t)rem_ms));
        }
        return;
    }

    u8g2_ClearBuffer(&u8g2);
    u8g2_DrawXBM(&u8g2, 0, 0, OLED_WIDTH, OLED_HEIGHT, epd_bitmap_hydra_logo);
    u8g2_SendBuffer(&u8g2);
    vTaskDelay(pdMS_TO_TICKS(2200));

    u8g2_ClearBuffer(&u8g2);
    u8g2_DrawFrame(&u8g2, 0, 0, OLED_WIDTH, OLED_HEIGHT);
    u8g2_SetFont(&u8g2, u8g2_font_profont22_mr);
    draw_centered(34, "HYDRA");
    u8g2_SetFont(&u8g2, u8g2_font_5x7_mr);
    draw_centered(50, "TACTICAL OS // READY");
    u8g2_SendBuffer(&u8g2);
    vTaskDelay(pdMS_TO_TICKS(1000));
}

static void hydra_display_task(void *pvParameters)
{
    (void)pvParameters;
    uint32_t frame = 0;
    int64_t idle_start_us = esp_timer_get_time();

    play_boot_sequence();

    while (1) {
        if (!display_enabled) {
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }

        int64_t frame_start_us = esp_timer_get_time();
        uint32_t next_delay_ms = HUD_TICK_MS;

        /* 1. Highest priority: active popup */
        if (is_popup_active) {
            if (xTaskGetTickCount() < popup_expire_ticks) {
                u8g2_ClearBuffer(&u8g2);
                draw_popup();
                u8g2_SendBuffer(&u8g2);
                vTaskDelay(pdMS_TO_TICKS(150));
                continue;
            } else {
                is_popup_active = false;
                oled_log_clear();
            }
        }

        const attack_status_t *status = attack_get_status();

        if (status->state == RUNNING) {
            if (last_attack_state != RUNNING) {
                attack_start_us = esp_timer_get_time();
            }
            last_attack_state = RUNNING;
            idle_start_us = esp_timer_get_time();

            const char *name = get_attack_name(status->type);
            u8g2_ClearBuffer(&u8g2);
            if (current_timeout > 0) {
                draw_running_timeout_hud(name, frame);
            } else {
                draw_running_infinite_hud(name, frame);
            }
            u8g2_SendBuffer(&u8g2);
            frame++;
        } else {
            if (last_attack_state == RUNNING) {
                idle_start_us = esp_timer_get_time();
            }
            last_attack_state = status->state;
            current_timeout = 0;

            wifi_sta_list_t sta_list = {0};
            esp_wifi_ap_get_sta_list(&sta_list);

            if (sta_list.num > 0) {
                idle_start_us = esp_timer_get_time();
            }

            bool play_gif = false;
            if (anim_available) {
                if (gif_mode == OLED_GIF_STANDBY) {
                    play_gif = true;
                } else if (gif_mode == OLED_GIF_SCREENSAVER &&
                           sta_list.num == 0 &&
                           (esp_timer_get_time() - idle_start_us) >= (int64_t)SCREENSAVER_IDLE_MS * 1000LL) {
                    play_gif = true;
                }
            }

            if (play_gif) {
                uint16_t d = step_anim_frame();
                if (d > 0) {
                    u8g2_ClearBuffer(&u8g2);
                    u8g2_DrawXBM(&u8g2, 0, 0, OLED_WIDTH, OLED_HEIGHT, anim_frame_buf);
                    u8g2_SendBuffer(&u8g2);
                    next_delay_ms = d;
                } else {
                    play_gif = false;
                }
            }

            if (!play_gif) {
                wifi_config_t wifi_cfg;
                char ssid[33] = "hydra";
                if (esp_wifi_get_config(WIFI_IF_AP, &wifi_cfg) == ESP_OK &&
                    wifi_cfg.ap.ssid_len > 0) {
                    size_t slen = wifi_cfg.ap.ssid_len;
                    if (slen > 32) slen = 32;
                    memcpy(ssid, wifi_cfg.ap.ssid, slen);
                    ssid[slen] = '\0';
                }

                u8g2_ClearBuffer(&u8g2);
                draw_standby_hud(frame, sta_list.num, ssid);
                u8g2_SendBuffer(&u8g2);
                frame++;
            }
        }

        int32_t spent_ms = (int32_t)((esp_timer_get_time() - frame_start_us) / 1000LL);
        int32_t rem_ms = (int32_t)next_delay_ms - spent_ms;
        if (rem_ms < 10) rem_ms = 10;
        vTaskDelay(pdMS_TO_TICKS((uint32_t)rem_ms));
    }
}

void hydra_display_init(void)
{
    ESP_LOGI(TAG, "Scanning for SSD1306 OLED...");

    if (!detect_ssd1306()) {
        ESP_LOGW(TAG, "SSD1306 not detected — display disabled");
        display_enabled = false;
        return;
    }

    display_enabled = true;
    anim_mutex = xSemaphoreCreateMutex();
    load_gif_mode_nvs();

    u8g2_esp32_hal_t hal_config = U8G2_ESP32_HAL_DEFAULT;
    hal_config.bus.i2c.sda = I2C_SDA_GPIO;
    hal_config.bus.i2c.scl = I2C_SCL_GPIO;

    u8g2_esp32_hal_init(hal_config);

    u8g2_Setup_ssd1306_i2c_128x64_noname_f(
        &u8g2,
        U8G2_R0,
        u8g2_esp32_i2c_byte_cb,
        u8g2_esp32_gpio_and_delay_cb
    );

    u8g2_SetI2CAddress(&u8g2, SSD1306_I2C_ADDR << 1);
    u8g2_InitDisplay(&u8g2);
    u8g2_SetPowerSave(&u8g2, 0);
    u8g2_SetContrast(&u8g2, 0xFF);

    xTaskCreate(
        hydra_display_task,
        "hydra_display_task",
        4096,
        NULL,
        5,
        NULL
    );
}

void hydra_display_set_attack_timeout(int timeout_sec)
{
    current_timeout = timeout_sec;
    attack_start_us = esp_timer_get_time();
}

void oled_log(oled_row_t row, int timeout_sec, const char *fmt, ...)
{
    if (!fmt) return;
    if (row > OLED_LINE2) row = OLED_LINE2;
    if (timeout_sec <= 0) timeout_sec = 3;

    char msg[32];
    va_list args;
    va_start(args, fmt);
    vsnprintf(msg, sizeof(msg), fmt, args);
    va_end(args);

    ESP_LOGI(TAG, "[OLED/%s] %s", OLED_SLOT_TAG[row], msg);

    if (!display_enabled) return;

    char *target = (row == OLED_HEAD)  ? oled_buf_head  :
                   (row == OLED_LINE1) ? oled_buf_line1 :
                   oled_buf_line2;

    strncpy(target, msg, sizeof(msg) - 1);
    target[sizeof(msg) - 1] = '\0';

    popup_expire_ticks = xTaskGetTickCount() + pdMS_TO_TICKS(timeout_sec * 1000);
    is_popup_active    = true;
}

void oled_log_clear(void)
{
    oled_buf_head[0]  = '\0';
    oled_buf_line1[0] = '\0';
    oled_buf_line2[0] = '\0';
    is_popup_active   = false;
}

void hydra_display_set_gif_mode(oled_gif_mode_t mode)
{
    if (mode > OLED_GIF_STANDBY) mode = OLED_GIF_BOOT;
    gif_mode = mode;
    save_gif_mode_nvs(mode);
}

oled_gif_mode_t hydra_display_get_gif_mode(void)
{
    return gif_mode;
}

bool hydra_display_install_anim(const char *tmp_path)
{
    uint16_t frames = 0;
    size_t   fsize  = 0;
    if (!validate_anim_file(tmp_path, &frames, &fsize)) {
        unlink(tmp_path);
        return false;
    }

    if (anim_mutex && xSemaphoreTake(anim_mutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        close_anim_locked();
        unlink(OLED_ANIM_PATH);
        if (rename(tmp_path, OLED_ANIM_PATH) == 0) {
            probe_anim_locked();
            xSemaphoreGive(anim_mutex);
            ESP_LOGI(TAG, "Installed OLED anim: %u frames (%u bytes, %s)",
                     frames, (unsigned)fsize, anim_ram_cache ? "RAM" : "SPIFFS");
            return true;
        }
        unlink(tmp_path);
        probe_anim_locked();
        xSemaphoreGive(anim_mutex);
        return false;
    }

    unlink(tmp_path);
    return false;
}

void hydra_display_delete_anim(void)
{
    if (anim_mutex && xSemaphoreTake(anim_mutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        close_anim_locked();
        unlink(OLED_ANIM_PATH);
        anim_available   = false;
        anim_frame_count = 0;
        anim_file_size   = 0;
        xSemaphoreGive(anim_mutex);
    } else {
        unlink(OLED_ANIM_PATH);
    }
}

void hydra_display_get_anim_info(bool *has_anim, uint16_t *frame_count, size_t *file_size)
{
    if (anim_mutex && xSemaphoreTake(anim_mutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        if (!anim_available) {
            /* Lazy check in case SPIFFS was mounted after init */
            struct stat st;
            if (stat(OLED_ANIM_PATH, &st) == 0) {
                probe_anim_locked();
            }
        }
        if (has_anim)    *has_anim    = anim_available;
        if (frame_count) *frame_count = anim_frame_count;
        if (file_size)   *file_size   = anim_file_size;
        xSemaphoreGive(anim_mutex);
    } else {
        if (has_anim)    *has_anim    = false;
        if (frame_count) *frame_count = 0;
        if (file_size)   *file_size   = 0;
    }
}
