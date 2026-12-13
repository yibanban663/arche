"use strict";
// 样子的入口。计算分成四块，对外仍是这一个模块：
//   shape/common.js   一份收下来的页、共用的常数
//   shape/bind.js     文字怎么绑到接口答复（含时间、时钟、格式化过的数字）
//   shape/tree.js     元素、临时面板、表格和列表怎么对齐
//   shape/publish.js  残留检查、变成样子、按访客的数据填回
//   shape/num.js      格式化过的数字的写法（千分位、小数位、百分号）：bind 认写法、common 填的时候用，两边是同一个
//   shape/dur.js      算出来的时长（3小时 15分）：档、0 写不写、补零；bind 认、tree 拿每一行核、common 填
const html = require("./html");
const crypto = require("crypto");
const { getPtr, W, findStr, flatten, escKey } = require("./jsonptr");
const { MARK } = require("./perturb");
const zoneLib = require("./zone");
const ops = { html, crypto, getPtr, W, findStr, flatten, escKey, MARK, zoneLib, num: require("./shape/num"), dur: require("./shape/dur") };
require("./shape/common")(ops);
require("./shape/bind")(ops);
require("./shape/tree")(ops);
require("./shape/publish")(ops);
module.exports = {
  makeRecord: ops.makeRecord, extract: ops.extract, probe: ops.probe, fillShape: ops.fillShape,
  resolveUrl: ops.resolveUrl, segsOf: ops.segsOf, skelOfHtml: ops.skelOfHtml, skelOfShape: ops.skelOfShape,
  urlTpl: ops.urlTpl, hasAcct: ops.hasAcct, apiIdentity: ops.apiIdentity, unescape: html.decode,
  URL_ATTR: ops.URL_ATTR, isDenyKey: ops.isDenyKey, LOGIN_API: ops.LOGIN_API, weight: ops.weight, num: ops.num,
};
