/**
 * 조이시티 임진왜란: 조선의 반격 웹샵 -> 구글 시트 '현질 가치' 자동 등록 웹 앱
 *
 * [설치 방법]
 * 1. 대상 구글 스프레드시트 -> 확장 프로그램 -> Apps Script 열기
 * 2. 이 파일 내용을 Code.gs에 붙여넣고 저장
 * 3. 프로젝트 설정 -> 스크립트 속성(Script Properties)에 API_SECRET 추가 (임의의 긴 문자열)
 * 4. 편집기에서 testConfig() 1회 실행 후 권한 승인
 * 5. 배포 -> 새 배포 -> 유형: 웹 앱
 *    - 다음 사용자 권한으로 실행: 나
 *    - 액세스 권한이 있는 사용자: 모든 사용자
 * 6. 발급된 웹 앱 URL을 GitHub Secret `APPS_SCRIPT_URL`에, API_SECRET 값을 `APPS_SCRIPT_SECRET`에 등록
 */

var SHEET_PRICE_REF = '단가 기준표';
var SHEET_CASH_VALUE = '현질 가치';
var BLOCK_START_COLS = [1, 6, 11]; // A:D, F:I, K:N
var BAND_STRIDE = 12; // 11행 블록 + 1행 공백

var ITEM_ALIASES = {
  '의욕': '의욕 100',
  '옥주 (덤)': '옥주',
};

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function testConfig() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var refSheet = ss.getSheetByName(SHEET_PRICE_REF);
  var valSheet = ss.getSheetByName(SHEET_CASH_VALUE);
  var secret = PropertiesService.getScriptProperties().getProperty('API_SECRET');

  if (!refSheet) throw new Error("시트를 찾을 수 없습니다: " + SHEET_PRICE_REF);
  if (!valSheet) throw new Error("시트를 찾을 수 없습니다: " + SHEET_CASH_VALUE);
  if (!secret) throw new Error("스크립트 속성 'API_SECRET'이 설정되지 않았습니다.");

  Logger.log('설정 확인 완료: %s / %s / API_SECRET 길이=%s', refSheet.getName(), valSheet.getName(), secret.length);
}

function buildItemLookup(ss) {
  var refSheet = ss.getSheetByName(SHEET_PRICE_REF);
  if (!refSheet) throw new Error("시트를 찾을 수 없습니다: " + SHEET_PRICE_REF);

  var maxRow = Math.min(Math.max(refSheet.getLastRow(), 1), 500);
  var values = refSheet.getRange(1, 1, maxRow, 3).getValues();

  var exactSet = {};
  var trimmedToExact = {};
  for (var i = 0; i < values.length; i++) {
    var rawName = values[i][1];
    if (rawName === null || rawName === undefined) continue;
    var exact = String(rawName);
    var trimmed = exact.trim();
    if (!trimmed) continue;
    exactSet[exact] = true;
    if (!trimmedToExact[trimmed]) {
      trimmedToExact[trimmed] = exact;
    }
  }
  return { exactSet: exactSet, trimmedToExact: trimmedToExact };
}

function mapItemName(rawName, lookup) {
  var trimmed = String(rawName || '').trim();
  if (!trimmed) return { name: '', mapped: false };

  var candidate = ITEM_ALIASES[trimmed] || trimmed;
  if (lookup.exactSet[candidate]) {
    return { name: candidate, mapped: true };
  }
  if (lookup.trimmedToExact[candidate]) {
    return { name: lookup.trimmedToExact[candidate], mapped: true };
  }
  return { name: trimmed, mapped: false };
}

function normalizePackageItems(rawItems, lookup, pkgName, unmappedOut) {
  var mappedList = [];
  for (var i = 0; i < (rawItems || []).length; i++) {
    var entry = rawItems[i];
    if (!entry || !entry.name) continue;
    var qty = Number(entry.qty || 0);
    if (!qty || qty <= 0) continue;

    var res = mapItemName(entry.name, lookup);
    if (!res.mapped) {
      unmappedOut.push({
        packageName: pkgName,
        itemName: res.name,
        qty: qty,
      });
    }
    mappedList.push([res.name, qty]);
  }

  // 8행 초과 시 동일 canonical 아이템 수량을 합산해 슬롯 절약
  if (mappedList.length > 8) {
    var merged = [];
    var indexByName = {};
    for (var j = 0; j < mappedList.length; j++) {
      var n = mappedList[j][0];
      var q = mappedList[j][1];
      if (indexByName[n] !== undefined) {
        merged[indexByName[n]][1] += q;
      } else {
        indexByName[n] = merged.length;
        merged.push([n, q]);
      }
    }
    mappedList = merged;
  }

  if (mappedList.length > 8) {
    for (var k = 8; k < mappedList.length; k++) {
      unmappedOut.push({
        packageName: pkgName,
        itemName: '[8행 초과 생략] ' + mappedList[k][0],
        qty: mappedList[k][1],
      });
    }
    mappedList = mappedList.slice(0, 8);
  }

  while (mappedList.length < 8) {
    mappedList.push(['', '']);
  }
  return mappedList;
}

function isDailyLabelOrName(label, name) {
  var s = String(label || '') + ' ' + String(name || '');
  return s.indexOf('일일상점') !== -1 || s.indexOf('일일 상점') !== -1;
}

function isWebshopLabel(label) {
  var s = String(label || '').trim();
  if (!s) return false;
  if (s.indexOf('[웹샵]') === 0) return true;
  return /^(일일\s*상점|한정\s*구성|오픈\s*기념|웹샵)/.test(s);
}

function extractIsoDate(text) {
  var m = String(text || '').match(/\[(\d{4}-\d{2}-\d{2})\]/);
  return m ? m[1] : null;
}

function scanExistingSlots(sheet) {
  var lastRow = Math.max(sheet.getLastRow(), 59);
  var maxBandRow = 1 + Math.floor((lastRow - 1) / BAND_STRIDE) * BAND_STRIDE;
  var readRows = Math.max(maxBandRow + 11, 59);
  var grid = sheet.getRange(1, 1, readRows, 14).getValues();

  var existingKeys = {};
  var occupiedSlots = [];
  var emptySlots = [];
  var highestBandStart = 1;

  for (var r = 1; r <= maxBandRow; r += BAND_STRIDE) {
    // 헤더행(r)이나 합계행(r+10)에 블록 틀이 있는 밴드만 유효 템플릿 밴드로 인식
    var bandHasTemplate = false;
    for (var ci = 0; ci < BLOCK_START_COLS.length; ci++) {
      var c = BLOCK_START_COLS[ci];
      var hdrPriceFormulaOrVal = grid[r - 1][c + 1];
      var sumLabel = grid[r + 9] ? grid[r + 9][c - 1] : '';
      if (String(sumLabel).trim() === '합계' || String(hdrPriceFormulaOrVal).trim() !== '') {
        bandHasTemplate = true;
        break;
      }
    }
    if (!bandHasTemplate) continue;

    highestBandStart = r;
    for (var cj = 0; cj < BLOCK_START_COLS.length; cj++) {
      var col = BLOCK_START_COLS[cj];
      var label = String(grid[r - 1][col - 1] || '').trim();
      var pkgName = String(grid[r - 1][col] || '').trim();
      var priceVal = Number(grid[r - 1][col + 1] || 0);

      if (!pkgName || pkgName === '품명') {
        emptySlots.push({ row: r, col: col });
      } else {
        existingKeys[pkgName + '__' + priceVal] = true;
        occupiedSlots.push({
          row: r,
          col: col,
          label: label,
          name: pkgName,
          priceVal: priceVal,
          range: colToA1(col) + r + ':' + colToA1(col + 3) + (r + 10),
        });
      }
    }
  }

  return {
    existingKeys: existingKeys,
    occupiedSlots: occupiedSlots,
    emptySlots: emptySlots,
    highestBandStart: highestBandStart,
  };
}

function appendTemplateBand(sheet, templateStartRow, newBandRow) {
  if (sheet.getMaxRows() < newBandRow + 11) {
    sheet.insertRowsAfter(sheet.getMaxRows(), newBandRow + 11 - sheet.getMaxRows());
  }

  var src = sheet.getRange(templateStartRow, 1, 11, 14);
  var dst = sheet.getRange(newBandRow, 1, 11, 14);
  src.copyTo(dst);

  // 복사된 3개 슬롯의 입력 셀(라벨/품명/가격, 품목/수량)만 초기화하고 VLOOKUP/SUM/서식은 보존
  var freshSlots = [];
  for (var i = 0; i < BLOCK_START_COLS.length; i++) {
    var col = BLOCK_START_COLS[i];
    sheet.getRange(newBandRow, col, 1, 3).setValues([['', '품명', 60000]]);
    sheet.getRange(newBandRow + 2, col, 8, 2).setValues([
      ['', ''],
      ['', ''],
      ['', ''],
      ['', ''],
      ['', ''],
      ['', ''],
      ['', ''],
      ['', ''],
    ]);
    freshSlots.push({ row: newBandRow, col: col });
  }
  return freshSlots;
}

function colToA1(col) {
  var s = '';
  while (col > 0) {
    var rem = (col - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    col = Math.floor((col - 1) / 26);
  }
  return s;
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return jsonResponse({ ok: false, error: '시트 작업 잠금 획득 실패(잠시 후 재시도 필요)' });
  }

  try {
    var expectedSecret = PropertiesService.getScriptProperties().getProperty('API_SECRET');
    if (!expectedSecret) {
      return jsonResponse({ ok: false, error: 'API_SECRET not configured in Script Properties' });
    }

    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.secret !== expectedSecret) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    var packages = Array.isArray(body.packages) ? body.packages : [];
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_CASH_VALUE);
    if (!sheet) {
      return jsonResponse({ ok: false, error: "시트를 찾을 수 없습니다: " + SHEET_CASH_VALUE });
    }

    var todayKst =
      String(body.todayKst || '').trim() ||
      Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');

    var lookup = buildItemLookup(ss);
    var state = scanExistingSlots(sheet);
    var templateBandRow = Math.min(state.highestBandStart, 49);

    var ended = [];
    var reopened = [];
    var normalizedPackages = [];
    var liveKeys = {};

    for (var i = 0; i < packages.length; i++) {
      var pkg = packages[i];
      if (!pkg) continue;

      var rawCategory = String(pkg.category || pkg.tab || '').trim();
      var name = String(pkg.name || '').trim();
      var priceKrw = Number(pkg.priceKrw || 0);
      if (!name || !priceKrw || priceKrw <= 0) continue;

      var isDaily = Boolean(pkg.isDailyShop) || isDailyLabelOrName(rawCategory, name);
      if (isDaily && !extractIsoDate(name)) {
        name = '[' + todayKst + '] ' + name;
      }

      var dedupeKey = name + '__' + priceKrw;
      if (liveKeys[dedupeKey]) continue;
      liveKeys[dedupeKey] = true;

      var baseLabel = isDaily ? '일일 상점' : (rawCategory || '웹샵');
      var label = baseLabel.indexOf('[웹샵]') === 0 ? baseLabel : '[웹샵] ' + baseLabel;

      normalizedPackages.push({
        name: name,
        priceKrw: priceKrw,
        dedupeKey: dedupeKey,
        label: label,
        items: pkg.items,
      });
    }

    if (normalizedPackages.length > 0) {
      for (var os = 0; os < state.occupiedSlots.length; os++) {
        var occ = state.occupiedSlots[os];
        if (!isWebshopLabel(occ.label)) continue;

        var occIsDaily = isDailyLabelOrName(occ.label, occ.name);
        var occKey = occ.name + '__' + occ.priceVal;
        var isLive = Boolean(liveKeys[occKey]) && (!occIsDaily || extractIsoDate(occ.name) === todayKst);

        if (!isLive) {
          if (occ.label.indexOf('판매종료') === -1) {
            sheet.getRange(occ.row, occ.col).setValue(occ.label + ' (판매종료)');
            ended.push({ name: occ.name, range: occ.range });
          }
        } else if (occ.label.indexOf('판매종료') !== -1) {
          var cleanLabel = occ.label.replace(/\s*\(판매\s*종료\)/g, '').trim();
          sheet.getRange(occ.row, occ.col).setValue(cleanLabel);
          reopened.push({ name: occ.name, range: occ.range });
        }
      }
    }

    var addedSlots = [];
    var skipped = [];
    var unmapped = [];

    for (var j = 0; j < normalizedPackages.length; j++) {
      var np = normalizedPackages[j];
      if (state.existingKeys[np.dedupeKey]) {
        skipped.push({ name: np.name, priceKrw: np.priceKrw });
        continue;
      }

      if (state.emptySlots.length === 0) {
        state.highestBandStart += BAND_STRIDE;
        var fresh = appendTemplateBand(sheet, templateBandRow, state.highestBandStart);
        for (var f = 0; f < fresh.length; f++) {
          state.emptySlots.push(fresh[f]);
        }
      }

      var slot = state.emptySlots.shift();
      var itemRows = normalizePackageItems(np.items, lookup, np.name, unmapped);

      sheet.getRange(slot.row, slot.col, 1, 3).setValues([[np.label, np.name, np.priceKrw]]);
      sheet.getRange(slot.row + 2, slot.col, 8, 2).setValues(itemRows);

      state.existingKeys[np.dedupeKey] = true;
      addedSlots.push({
        name: np.name,
        priceKrw: np.priceKrw,
        row: slot.row,
        col: slot.col,
        range: colToA1(slot.col) + slot.row + ':' + colToA1(slot.col + 3) + (slot.row + 10),
      });
    }

    SpreadsheetApp.flush();

    var added = [];
    var formulaErrors = [];
    var errTokens = ['#VALUE!', '#REF!', '#NAME?', '#DIV/0!', '#ERROR!', '#N/A'];

    for (var a = 0; a < addedSlots.length; a++) {
      var info = addedSlots[a];
      var display = sheet.getRange(info.row, info.col, 11, 4).getDisplayValues();
      for (var dr = 0; dr < display.length; dr++) {
        for (var dc = 0; dc < display[dr].length; dc++) {
          var cellText = String(display[dr][dc] || '');
          for (var et = 0; et < errTokens.length; et++) {
            if (cellText.indexOf(errTokens[et]) !== -1) {
              formulaErrors.push({
                range: info.range,
                cell: colToA1(info.col + dc) + (info.row + dr),
                value: cellText,
              });
            }
          }
        }
      }

      added.push({
        name: info.name,
        priceKrw: info.priceKrw,
        range: info.range,
        efficiency: display[0][3],
        totalOkju: display[10][1],
        totalJade: display[10][3],
      });
    }

    return jsonResponse({
      ok: true,
      ended: ended,
      reopened: reopened,
      added: added,
      skipped: skipped,
      unmapped: unmapped,
      formulaErrors: formulaErrors,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    lock.releaseLock();
  }
}
