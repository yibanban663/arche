# v0.49.0

样子填槽：算出来的时长（“3小时 15分”“2天 1小时”一类，同在 `RBI_SHAPE_TEXT` 后面，缺省关着）——体验计划 C 流里那张列表页上最后留空的一格。答复里的一个数（秒，或者毫秒）页面照自己的写法写出来，单位的换算不是十的整次方，原来一律留空。

- **换算只有一张表**：天、小时、分、秒（汉字，或者缩写）。这是“量级单位的数不放单位表”那一条的例外——不是十的整次方，没法从数上认。用哪种写法（`小时` 还是 `时`，`h` 还是 `hours`）是页面自己的，两份底行上见到的几档是起头，别的行上见得到的（底行不到一天，别的行有“天”）从行上补。
- **数是哪来的**：答复里的一个数（秒，或者毫秒），或者两个时间值的差（开始、结束）。
- **不猜的几处拿每一行核出来**：零头怎么整（整掉、四舍五入、进上去），最前面、夹在中间、最后面的 0 写不写（“1天 5秒”是把中间的 0 也省了的页面），补不补零。每一行（两份的）都得照它自己的值写出页面上实际的字才认。0 写不写核不出来的按“两头的 0 不写、夹在中间的 0 写”；同一个位置上有的行写、有的行省的，说不清，留空；零头怎么整在行上分不出的几种，来的人的数照它们写出来一样才写。
- **没见过的留空**：只见过小时、分钟的，来的人的数够得上一天——行上见过这么大的数照小时写的才写。在每一档上各自四舍五入的、写成带小数的、千分位的、不是这几档的，不认（有一行写不出：这一格留空，记一笔：每一处在几行上写得出、答复里哪个位置像这个时长，只有位置和个数）。
- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——一张合成页上 0 省掉的写法、毫秒、0 留着的写法、底行上没有的档、零头四舍五入的、两个时间值的差、每一档各自四舍五入的留空、没见过的数留空、中间的 0 也省掉的页面、同一个位置有的行写有的行省留空并记一笔、关着时照旧留空；样子里没有任何一个数的原文。
- 文档：`docs/EDGE.md`、`docs/role-shape.md`、`docs/standing.md` 各多一句，`docs/ux-two-days.md`，`test/README.md`。

# v0.48.0

走查的六个数进了仓库（体验计划「前置 P2 指标进走查」）：`tools/ux-metrics.js`。走查每一步记下的读数（两边各自的第一帧和停稳、整页换 / 原地改 / 原地改不成的累加数）喂进去，出来的是计划里要走查脚本打印的那一段 JSON：六个数和判定。可以带上边缘的状态（每页几格、留空几格）和并发压测的中位数。输出里只有数——页面的名字只拿来比“是不是同一页”，不进输出。量不出来的是 null，不算过。

- 算法定了几条：第一步（冷启动）不算；M2 只算点了之后去了别的页的；M3 看的是留在同一页的那几步里整页换了几次；M4 的线是九格里最多两格，按人收的页不走样子、不算。
- 计划里要先证的那一条是用例：给每个点击加 300 毫秒，M2 的中位数涨 300 毫秒（涨不到 250 这个读数不算数），判定从达到变成没达到。
- 走查脚本本身不在仓库里，没有改；它每一步记下的读数照文件头上的格式写（一行一个对象，或者一个数组），末尾调一下这个工具就是那一段 JSON。
- 用例（先在旧代码上跑红的）：新增 `unit/ux-metrics.test.js` 九条。
- 文档：`docs/ux-two-days.md`（结果表里 P1、P2 两行；六个数的表换成这个工具出的数）、`test/README.md`、两个 README 的目录说明。

# v0.47.1

文档：体验计划（#94）清掉现场信息之后的计划和实施结果落库（`docs/ux-two-days.md`）。计划原文来自 #94，原作者的分支没有合——那一份里有实验室的地址、路径和脚本名。这一份只有计划、每条流的 PR 和六个数的实测结论（没达到的照实写），录屏留在实验室里。

# v0.47.0

样子填槽：列表行逐行核对时的一处漏洞。拿 v0.46.0 的镜像再抠了一遍那张列表页：留空 3 → 2 格。排查记录新加的“几行核不上”说出剩下的「/ 5 条」那一格其实每一行都对得上——页面在格子末尾留了一个空白，核对时页面上的字去了首尾空白、填出来的字没去，差一个字符就当成核不上、整格留空。现在两边都去了首尾空白再比（和拿每一行核写法的时候一样）。不在开关后面：和开关没关系。

- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——格子末尾带一个不换行的空格的列表，开着、关着都填得上，末尾的空白照页面的留着。
- 文档：`docs/role-shape.md` 多一句，`test/README.md`。

# v0.46.0

样子填槽：一处预筛的漏洞（同在 `RBI_SHAPE_TEXT` 后面）。拿 v0.45.0 的镜像、开关开着把一张真实列表页重新抠了一遍：留空 7 → 3 格（两个短数、带量级单位的数、页面自己数的个数都填上了），状态字那一格还空着。原因在合成用例里复现了：列表行里“写出来的字种类太多就先排掉”（名字这一类）是把两份合起来数的，换了数据的那一份每一行认不得的值都写成一个「字.值」，行数一多，加上真实的那一种就过了上限，整格被排掉。现在看两份各自有几种字。

- 排查记录多一样：核不上的那一格一共几行核不上（`differ=`，只有个数）。一行的是数据变了，行行都是的是指针找错了。
- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——16 行的列表，真实数据只有一种状态，换了数据的 15 行一行一个字：开着时状态字是槽；两行核不上的格，记录里有 `differ=2/5`，没有页面的字。
- 文档：`docs/EDGE.md`、`docs/role-shape.md` 各多一句，`test/README.md`。

# v0.45.0

样子填槽第三轮：带量级单位的数（`12.3万`、`2.3亿`、`2.5K`）——上一轮那张页上剩下的两格里的一格。同在 `RBI_SHAPE_TEXT` 后面，缺省关着。

- **次数从数上认**：数是答复里的值除以十的几次方，`12.3万` ← 123456 是 4。仓库里没有单位的表，单位的字是页面自己的；不是十的整次方的（按小时、按千字节写的）不认。
- **末尾的零**：页面省掉的照省（`3万`），固定写一位的照写（`3.0万`）；够不上最小一档的数原样写（`856`）。
- **列表里**：两份底行上只见得到一档（万），别的行够上了更大的一档（亿）的，照那一行写的字补上，再拿每一行核；四位数分不分位也拿行上看。
- 没补的：算出来的时长（“3小时 15分”一类）——照旧留空。
- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——一张合成页上省零的写法、固定一位小数的写法、底行够不上的“亿”、关着时照旧留空、小时这种不是十的整次方的开着也留空。
- 文档：`docs/EDGE.md`、`docs/role-shape.md`、`docs/standing.md` 各多一句，`test/README.md`。

# v0.44.0

样子填槽第二轮：照一张真实列表页上留空的格子补认三类（同在 `RBI_SHAPE_TEXT` 后面，缺省关着）。上一版在那张页上一格也没少留空——v0.43.0 的排查记录说出每格的字长什么样（只有字符类别）之后，才看清是些什么：

- **太短的数**：个位数没进“值 → 位置”的表；页面自己排了次序时头一行又不是答复里的头一个元素，原来“找哪个字段正好是它”的办法找不着。现在在两份的全部行里找哪个位置上有这个值（说得上好几处的都记上，拿每一行再核）。也管包在字里的（“/ 5 条”）。
- **页面自己数出来的个数**（“共 46 条 / 46 条项目”）：数不是答复里的值，是某个数组有几个元素。两份里数以外的字一样、两份不一样的数正好是同一个数组在两份里的长度，而且每个数只说得通一个数组，才认；两边一样的数当固定的字。
- **只有一种状态的状态字**：真实数据里只见过一个值，原来要两个值才认对照表。现在另一份（换了数据的）行写出了别的字，也算看出了“字跟着值变”；见得够多的几个值写出来都是同一个字的仍不认。换了数据的那一份在认不得的值旁边写的就是那个值的（“字.值”），不再把整张表否掉：进表的字才要求是页面自己的，这种值不进表。
- 没补的：带量级单位的数（“12.3万”一类）、算出来的时长（“3小时 15分”一类）——那张页上还有两格，照旧留空。
- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——一张合成页（页面自己排序）上三类四格，开着时都填上、关着时都留空。
- 文档：`docs/EDGE.md`、`docs/role-shape.md`、`docs/standing.md` 各多几句，`test/README.md`。

# v0.43.0

样子填槽：徽章（体验计划 C 流的“布尔与徽章”）。列表行里照一个值写出来的字（状态标签），外面那个元素的 class 常跟着同一个值变（`badge on` / `badge off`）。以前两份底行都有的类名留在元素上，跟着值变的那几个没了——标签的字有了，颜色没跟上。现在跟着值变的那几个类名进同一类对照表（值记摘要、类名是页面自己的），填的时候照这个人的值写回去。同在 `RBI_SHAPE_TEXT` 后面，缺省关着。

- 对得出的条件：每个值在各行上的 class 都一样；类名都是页面自己的（不含答复里的值，也不就是那个值本身）；跟着值变的那一段不是空的。对不出的不动：只留两边都有的类名。
- 来的人的值不在表里：只写两边都有的那几个类名。
- 排查记录多两样（只有结构，看不出写了什么）：留空的格，两份上的字长什么样（`shape=`：数字 9、小写 a、大写 A、汉字 C、空白 _，常用的标点留着，别的都是 x）；列表行里留空的格，两份各行的字各是什么样、各见过几行（`blank-kinds`）。查“这一格为什么留空”时用。
- 用例（先在旧代码上跑红的）：`unit/shape.test.js` 多一条——跟着值变的写回去、每一行都一样的不动、不照这个值变的不绑、类名里带着答复里的值的不绑。合成站点的 `/deals` 页里状态的元素带上跟着变的 class，`e2e/edge-shapetext.test.js` 跟着改（开着时第三个人拿到的是写着自己状态的 class）。排查记录那两样各有一条断言（也断言记录里没有原文）。
- 文档：`docs/EDGE.md`、`docs/role-shape.md`、`docs/standing.md` 各多一句。

# v0.42.0

样子填槽：页面自己算出来的字里，认得出的三类不再留空（体验计划 C 流）。**缺省关着**：`RBI_SHAPE_TEXT=1` 才开，关着时和以前一模一样（这种格子照旧留空）。

- **开关**：`RBI_SHAPE_TEXT`（见 `docs/EDGE.md`“页面自己写出来的字”）。只管抠样子的那一步——开着抠出来的样子，之后关掉开关照样填得出；关着时抠的，开了开关也不变，要这一页重新抠一次才有。
- **格式化过的数字**（千分位、固定的小数位、百分号、正数带加号，前后可以带着固定的字）。以前这种格子一律留空：字不是答复里的值，对不上指针。现在两份上的字都是「一段字 + 一个数 + 一段字」、前后的字两边一样，这个数在两份里是同一个接口同一个指针上的值照同一种写法写出来的，就是槽。样子里只记写法（`edge/lib/shape/num.js`：千分位的记号、小数位、加号、百分号），不记任何一个账号的数；填的时候照这种写法把这个人的值写出来。两份的写法合不到一起的不算；整页里有好几个值都说得通的不算；列表行里的拿每一行再核，好几处候选都记着，这个人在几处写出来不一样就留空。他的值不是数（缺的、`null`、一段说明）：这一格留空，别的格照常。
- **补零的中文日期**（2026年01月05日，带不带时刻）：时间写法里多了这一种。
- **照一个值写出来的字**（状态 Running / Stopped）：只在列表行里认。两份的每一行放在一起，同一个值在哪一行写出来的字都一样、至少两个值、每个值在两行以上或者两份里都见过，记成「值 → 字」的对照表；值记摘要，字是页面自己的写法。这个人的值不在表里，这一格留空。好几个字段都说得通的都记着，这个人写出来不一样就留空。写出来的字里带着答复里的值（拼出来的）不做；每一行写的字都一样的（固定的字）不动它。
- 一行里能绑的绑、绑不了的单格留空：这条原来就在（核对每一行），补了一条用例钉住（九格里两格对不上，其余七格照常）。
- 没做的：布尔值绑到属性在不在（徽章、颜色）；整页里（不在列表行里）的「照一个值写出来的字」——只见过一两个值，没有足够的行来对，照旧留空；两份上文字一样的格式化过的数字——没有“两份对得上”的证据，照旧当固定文字。
- 用例（都是先在旧代码上跑红的）：`unit/shape.test.js` 多三条——格式化过的数字（整页里的、同一个账号收两次的、列表行里的、好几个值都说得通的、两份写法对不上的、不是单独的一个数）、补零的中文日期、列表行里照一个值写出来的字（对照表、只见过一次的值不认、两个字段都说得通时要对这个人一致、固定的字不动、拼出来的不做；只有一个账号、第二份换了数据收的也对得出）；每条里也都比了关着的时候（照旧留空）。原来“格式化过的金额留空”那一条留着（关着时照旧留空），多了开着时填上的一段。`e2e/edge-shapetext.test.js` 是新的一条：整套环境里合成站点的 `/wallet` 页（余额照页面自己的写法写出来）和 `/deals` 页（一张列表，每行的状态是页面照答复里的值写出来的字），样子按只有一个账号的做法抠；开着时同角色的第三个人拿到的是写着自己余额和自己每一行状态的填好的页，关着时这些格子是空的，其余一字不差，样子文件里没有谁的余额和名字。`e2e/edge-main.test.js` 里“样子文件里没有列表上的字”那一条原来可能对着一份还没写入样子的文件比（文件里只有学到的链接）：改成等样子落了盘再比。合成站点多两页（`/wallet`、`/deals`）。
- 文档：`docs/EDGE.md` 多一节“页面自己写出来的字”和环境变量一行；`docs/role-shape.md`“怎么把数据从整页里抠出去”多一段；`docs/standing.md` 多一节“页面自己算出来的字”，“代码放在哪”多一行。

# v0.41.0

图形三处修（内嵌图形、图标文件查下来真有问题的三处），资源入口补上用例。

- **引擎改写地址时把 `#` 后面的丢了**：图标雪碧图 `<use href="icons.svg#i">`（相对写法、带源站主机名的写法）、视频从哪一刻放（`clip.mp4#t=7`）、样式里 `url(icons.svg#m)`，改写成 `/m/…` 之后 `#i` 没了——图标文件取回来不知道选哪一个，画出来是空的。从根写起的（`/icons.svg#i`）一直是整串留着的，别的写法却丢了。现在都留着（`lib/page-helpers.js` 的 `toProxyUrl`）。
- **边缘解析文档时，图形里带大小写的元素结束标签配不上**（`linearGradient`、`clipPath`、`feGaussianBlur` 这些）：开始标签留着原样，结束标签却按小写去找。它后面的兄弟元素全成了它的子元素——比如跟着 `clipPath` 的图形不再画出来。现在配对时两边都不分大小写（`edge/lib/html.js`）。
- **净化**：动画元素改的是事件属性的（`<animate attributeName="onclick" to="…">`）整个不留——这是换一条路往页面上写事件属性，以前原样放过去了。`attributeName` 不再当成地址：老写法 `xlink:href` 里带着冒号，以前被当成协议拿掉，这个动画就白写了。
- **资源入口（`/m/<路径>`）原来一条用例也没有**：新文件 `e2e/edge-assets.test.js` 两条。不开浏览器看边缘的应答（图片、图标文件、字体给；没有哪一页引用过的、源站的脚本文件、名字像图片其实是个页面的、别的站的、不走 `/m/` 的都不给；应答头）。真浏览器里图标真的从图标文件里取出来画上了（8×8 的框，不是空的）、图片整个到、坏的还是坏的、别的什么都没要。这两条在旧的引擎上是红的。
- `unit/clean.test.js` 多两条：内嵌图形整个留着（页里的 `#编号`、站内文件的 `/m/…#编号`、指到页里的填充和裁剪、动画），指到外站、脚本、事件的不留。在旧代码上是红的（上面解析和净化的两处）。`e2e/engine.test.js` 多一条：带 `#` 的地址改写后留着（三种写法）、样式块里的也是、字体是站内文件。
- 文档：`docs/EDGE.md`“访客能拿到什么”里资源和内嵌图形两条写全；“净化放进线程”补上量过的数（两核的边缘上，一两百毫秒一页的样子填好的页：1 个人开开关一样，2–5 个人略快，20 个人反而慢，80 个人中位数快两成、最后一个人差不多——人少、核少别开）。

# v0.40.0

净化放进线程（缺省关着，`RBI_SANITIZE_WORKERS=N` 才开）。

- 为什么：按人收的整页、样子填好的页，发出去之前都要净化一遍（解析、拿掉不该出去的、写回），缺省在边缘的主线程上做。几十个人同时打开一页时一份接一份排着，谁都要等，别的请求也跟着等。
- 现在：开着时放进 worker 线程池（`edge/lib/tidy-pool.js`、`tidy-worker.js`），主线程只管收发。
- 不变的：做的还是同一段净化（`lib/clean.js`），结果和主线程上做的一字不差；净化不了的页照旧不给；线程只做纯计算，页对象上只有文档那几项进线程，不带会话、凭证。
- 线程出事：线程里没接住的错、线程退出——手上那一页回到主线程上做，再起一个线程；线程起不来就全部回到主线程上。
- 计数多一项 `pool`（`size`、`done`、`fallback`、`rebuilt`、`refused`）；关着时没有。
- 测试（都是先在旧代码上跑红的）：新文件 `unit/tidy-pool.test.js` 四条（线程里做的和主线程上一字不差；净化不了的页一样不给；线程忙着的时候主线程的心跳远小于一页的工夫，而同样几下放在主线程上做会把主线程挡住整段；线程死了，那一页回到主线程上做、新线程接上）。新文件 `e2e/edge-workers.test.js` 一条（开着时边缘给的文档和关着时一字不差：样子填好的页、按人收的页、要净化的页；计数里有线程那几项）。整套环境多一个可调的 `sanitizeWorkers`。
- 顺带：文字里源站地址换成圆点的那一段（原来的 `scrubText`）挪到 `edge/lib/scrub.js`，主线程和线程用的是同一个。
- 文档：`docs/EDGE.md` 多一节“净化放进线程”、环境变量多一行；`docs/standing.md` 多一节“净化放进线程”。

# v0.39.0

吞吐两条（F 流）。

- 压缩：大的回答按访客浏览器收得下的压着发。以前只认 gzip；现在收得下 br 就给 br（比 gzip 小一到两成），不然 gzip，都不收的原样给。同一份压一次、留着用，先后用几种问法要，各压各的。文档、脚本、样式这些文字类的、2 KB 以上才压。br 的质量取 5（和 gzip 的 6 差不多的工夫）。
- 短缓存的上限写进文档：最多 `RBI_PAGE_CACHE_MAX` 份（缺省 200），到了先丢放得最久没人要的；另有一道按大小算的（一共 64 MB）。这两道原来就有，这次补了一条用例。
- 测试（压缩那条先在旧代码上跑红）：新文件 `e2e/edge-encoding.test.js` 一条（固定脚本两万多字节：收 br 的拿到 br、解开和原样一样、不到原样的四成、比 gzip 小；只收 gzip 的拿到 gzip；两个都收的拿到 br；只收 identity 的、什么都不收的原样给；先后这么要过之后原样要的还是原样。合成站点的页面文档不到 2 KB，说收得下 br 也原样给）；新文件 `e2e/edge-cache.test.js` 一条（上限调到 2 份：第三份进来丢的是放得最久的那份，刚要过的那份还在；把“要过就又算新的”那一句去掉这条就红）。整套环境多三个可调的：`pageCacheMax`、`pageTtlMs`、`noShapes`（关掉后台收样子：有了样子页就是照样子填的，数不了“收了几次”）。
- 用例修一处：`e2e/edge-morph.test.js` 里“手上的 DOM 和整页换上去的一样”的核对，没有等答复读齐、也没有等它比完再做下一步，慢机器上会拿上一份答复来比（连着回来两份的那一步偶发红）。现在每次核对都等读齐、比完再往下走。把答复印下来故意推迟 400 毫秒：旧写法红，现在绿。
- 文档：`docs/EDGE.md`“访客能拿到什么”多一条、环境变量一行跟着写全。

# v0.38.0

接着用他留着的那一页，更贴他真做过的；一串操作重放时每一步等它带出来的数据请求。

- 改了已经交出去的输入，不再从头做一遍。他停了停又改框里的字，以前这一串对不上“这一页做过的”：那一页重新打开、整串从头重放（比接着用慢一倍多）。而且从头重放是错的——它会拿新的字把之前那一下“查询”再做一遍，源站上他看的是查出来的那一页，交回来的是另一份。现在对得上就接着用：只把改了的值重设一遍，再做新做的几步。固定脚本交来的一串里位置不挪（点按往后添，输入只改自己那一项的值），所以对的是同一个位置上的同一个控件；点按变了的对不上，照旧从头做。边缘里原来只认“做过的正好是这一串的开头”，现在是 `carries()`。
- 一串操作重放，一步做完、它带出来的数据请求都回来了再做下一步（引擎 `lib/capture.js` 的 `drain()`：库那一条路在 `replay()` 里；收 DOM 的服务那一条路靠消息上的 `more`）。访客真做的时候是看得到这一步的结果才做下一步的；紧接着做，头一下点开的东西还没画出来，第二下就落空，或者筛选用的是还没回来的那一批行。这一步之前就在途的请求不算（页面上自己一直在问的那种）；这一步没带出请求来只多等 40 毫秒；每一步最多等 2 秒。
- 这一条没有做开关：它是重放得对不对，不是多出来的一种行为。
- 计数多两个：`againIn`（接着用、只做还没做的）、`againFresh`（对不上，那一页重新打开从头做）。
- 测试（都是先在旧代码上跑红的）：`e2e/engine.test.js` 多一条（两下点击连着重放，第二下落在第一下点开的按钮上）；新文件 `e2e/edge-again.test.js` 三条（改了已经交出去的字，不替他拿新的字再查一遍；留着的那一页到期之后只好从头做一遍，第二下照样落得上去；真浏览器里上一次还没回来他又输了字，回来之后接着交上去、不从头做）。合成源站多一个开关 `chain`（列表页上多一个按钮：点了先问一个接口，答复回来才画出第二个按钮），整套环境多一个 `keepMs`。
- 文档：`docs/API.md` 的 `actions`、`docs/PROTOCOL.md` 的 `dom`、`key`、`docs/EDGE.md`“一个人的页留着”、`docs/standing.md`“页短留”跟着写明。

# v0.37.1

原地换的修复：对着改的时候把 body 自己的属性（class、样式）拿掉了。

- 问题：v0.37.0 里对着改是从 body 自己开始比的，而解析在一边的那个 body 上没有属性——于是每原地改一次，页面的 body 就丢一回它自己的 class 和样式（靠 body 的 class 写的样式全失效）。整页换不受影响。
- 现在：只比 body 下面的。body 自己的属性照旧每次由边缘给的文档设一遍（和整页换时一样）。
- 测试：`e2e/edge-morph.test.js` 开着的那条让合成站点的 body 带上 class 和样式，每一步核对它们还在（这一条在 v0.37.0 上跑红）。核对不过的时候打出第一处差在哪儿（合成站点的数据）。合成源站多一个开关 `bodyAttrs`。
- 只在开着原地换（`RBI_MORPH=1`）时有影响；关着时和以前一模一样。

# v0.37.0

原地换（缺省关着，`RBI_MORPH=1` 才开）：还在这一页的操作回来时，固定脚本不把 body 下面整个换掉，对着手上的改。

- 为什么：页内点一下、输两个字，回来都是整页替换——闪一下，鼠标指着的元素、正在跑的动画、图片都从头来一遍。
- 现在：新的这一份仍然是边缘净化好的整份文档。固定脚本先把它解析在一边（不挂在文档上），再和手上的对着改：标签对得上的元素原地留着，只改属性和文字；对不上的拿掉，新的插进来。子节点按种类找最长的一串先后次序一样的来对着（一样长的几串里挑字对得上的多的那串），所以行多了一行、少了一行，前后的行还是原来那些元素，不是错一位一路改到底。一边有几百上千个子节点的那一层不找，整层换。
- 不变的：这里只管怎么把文档放上去，不拼、不改它的内容，接口答复不经过访客脚本。他还没发出去的输入、焦点照旧由原来那一套放回去；输入框还是原来那一个。去别的页（点链接、前进后退）照旧整页换。
- 换完之后的 DOM 和整页换上去的一模一样（用例里每一步都比过）。注释、模板和别处不一样的整个换。
- 对着改到一半出错：整页换上去，和以前一样，不出错；这一份文档里下一下照旧接着试。
- 进度条和提示条是固定脚本自己的，不参与比，改完还在原地：进度条不再在换的那一刻消失。
- 边缘只多一样：开着时文档里多一行 `<meta name="rbi-morph" content="1">`。`__rbiDebug()` 里多 `swaps`（整页换了几次）、`morphs`（原地改了几次）、`morphFail`（原地改不成、退回整页换几次）。
- 测试：新文件 `e2e/edge-morph.test.js` 两条真浏览器用例（开着的那条先在旧代码上跑红）。缺省关着：同一页上的操作照旧整页换，文档里没有那一行。开着：行多出来、最前面的两行删掉（后面那行认得出是后面那行）、边输边筛、改了框里的字、表单里输字再提交——每一步元素还是原来那些、焦点没离开输入框，并且手上的 DOM 和“同一份文档整页换上去”的一样；去别的页整页换；改到一半出错退回整页换、页面是对的，下一下照旧原地改；上一次还没回来又输了字，换完还在框里、接着交出去。合成源站多一个开关 `fewer`（项目页上多一个按钮：删掉最前面的两行）。整套环境里缺省也是关着，`startStack({ morph: true })` 才开。
- 文档：`docs/EDGE.md` 多一节“原地换”、环境变量多一行；`docs/standing.md` 多一节“原地换”。

# v0.36.0

直达兜底（缺省关着，`RBI_REACH=1` 才开）：清单里有、这个角色却没走过的页，直接输地址打开不再是 404，放他按人收一次。

- 为什么：清单是用某个角色学出来的。别的角色没走过的页，直接输地址打开就是 404，得先从别的页点进去。
- 开着时：只对“打开一页”的请求生效（整页打开、应用内换页不带操作的），用的是他自己的凭证——源站给不给他这一页是源站的事。收成了，这一页就是他走过的页（和样子一起存盘，重启不丢），以后照常。
- 不变的：清单外的照旧 404；预取、点按、交回操作不走兜底；不拿别的角色的样子，不拿别人的文档。
- 收不成的（源站把这一页带到别处、超时、出错）：同一条路径试过一次之后 `RBI_REACH_WAIT_MS`（缺省 30000 毫秒）里不再试，这一页也不算他走过的（样子那边这一次留下的记录撤掉）；每个角色每分钟最多试 `RBI_REACH_MAX`（缺省 3）次。
- 计数多一个：`shapes.reachTry`。`edge/lib/roles.js` 多 `mayReach()`、`reachFailed()`；`pageAllowed` 多一个参数。
- 测试（都是先在旧代码上跑红的）：`unit/roles.test.js` 多两条（一条路径一段时间里只试一次、每个角色每分钟的上限；没收成的那一次记录撤掉）；新文件 `e2e/edge-reach.test.js` 两条（缺省关着照旧 404、什么都不收；开着：放他进来收了一页、是他自己的数据、以后这个角色走得到这一页，清单外照旧 404，预取和点按不走兜底，收不成的同一条路径那一段里不再试也不再收、过了那一段再试就成）。整套环境里缺省也是关着。
- 文档：`docs/EDGE.md` 多一节“没走过的页”、环境变量多两行；`docs/standing.md` 多一节“直达兜底”。

# v0.35.0

预取（缺省关着，`RBI_PREFETCH=1` 才开）：访客可能要去某一页时，边缘先把这一页填好、按人留在短缓存里；他真点的时候固定脚本当场换上来。

- 为什么：样子已经在的页，打开一次是“用这个人的凭证向源站取数据、填进样子”，再加一个来回；点链接到换上页面，比源站上自己换页慢一截。指着链接的时候就把这些做完，点下去只剩换文档。
- 边缘：`POST /rbi/page { path, warm: true }` 只填样子已经有了的页（这个角色有这一页的样子，这次地址的接口地址也记下了）。不收页、不等正在收的样子、不占收页的名额，也不让谁让路。预取不了的回 204，他真点的时候照常。清单外的 404、没登录的 401；空壳页、“人人相同”的页、标了“按人收”的页不预取。短缓存里已经有他还新鲜的那一份：就是它，不重取、不续时间。答复里多 `ttl`（还能用多久）和 `skel`（这一页的骨架，只有标签）。`edge/lib/roles.js` 多一个 `warm()`。
- 固定脚本：鼠标指着站内链接 50 毫秒（掠过的不算；键盘聚焦到链接上、手指按到链接上也算）就替他要那一页。同一条路径 5 秒里只要一次，同时要着的不超过两个，手上在忙时不要，他正看着的这一页不要。要到了留给他点的那一下：点下去不再发请求、当场换上来（实测 2 毫秒上下）、不亮进度条；只用一次，放久了就不用。要不到不出声，连着三次要不到这一份文档里不再要。固定脚本里没有站点的路径：要去的是哪一页，是从链接上读的。
- 放了一小会儿才点的（过了 800 毫秒）：先当场换上来，再悄悄要一份重新取的（`POST /rbi/page { path, refresh: true }`：丢掉他自己短缓存里的那几份）。取回的和手上这一份不一样、他还没在这一页上做什么，才换上去；一样就什么都不动。不出声、不亮进度条。比的时候元素编号、时间那一格里的字不算。
- 骨架：这一页是他自己换上来的，边缘那边不一定记着它的骨架。所以 `/rbi/act` 可以带 `skel`（一串字，不长于 256 KB），点之前照旧对骨架——用他带回来的那一副，对不上就不替他点、把真实页面给他。不成形的当没带。
- 计数多四个：`warm`、`warmOk`、`warmHit`、`warmSkip`。开着时文档里多一行 `<meta name="rbi-prefetch" content="1">`，固定脚本看它才去要；`__rbiDebug()` 里多 `warmKept`、`warmOff`、`warmFail`、`warming`、`refreshed`、`skel`（长度）。
- 缺省关着时这些一律不理：预取回 204，`refresh`、`skel` 当没带，文档里没有那一行，固定脚本和以前一模一样。
- 测试：新文件 `e2e/edge-prefetch.test.js` 七条（都是先在旧代码上跑红的）。不启动浏览器的三条：缺省关着时什么都不变；预取给谁、给什么、不给谁、不收页；预取来的那一页上点之前对骨架（边缘手里没有这一页的记号时，用的是他带回来的那一副——把这一处去掉，这条就红）。真浏览器四条：指着链接就去要，点下去不再发请求、当场换上来、不亮进度条，同一条路径 5 秒只要一次；放久了的不用，从预取来的那一页上点一下照旧替他点；要不到不出声，连着三次就不再要，他真点不受影响；放了一小会儿才点的先当场换上来，源站变了才悄悄换成重新取的，没变就什么都不动。整套环境里预取也是缺省关着，哪条用例要开得自己说。
- 文档：`docs/EDGE.md` 多一节“预取”、环境变量多一行、入口表跟着改；`docs/standing.md` 多一节“预取”。

# v0.34.1

等样子的访客不再一直等。

- 为什么：同角色同页，第一个人触发了收样子，紧接着来的人以前等这一次一直等到收完（等到了就是填好的页）。可是抠样子要连着收几遍（一边没画完还要再收一对），十来秒；连着几遍都没抠成的页，等的人是白等。录屏对比里撞上的几次：访客点一个链接，同一页平时 2 秒半，这一次等了 4 秒多、10 秒多。
- 现在：等过 `RBI_SHAPE_PARK_MS`（缺省 1000 毫秒）还没收完，就照常为他收一页；后台那一次当场让路（不算抠失败，过一会儿再试）。
- 他不陪等的那一刻起就算“在用引擎的访客”：别的后台收页照常等他空下来。顺手补上一个漏洞：等着的人手里一直带着“在等”的记号，让路的那一套看不见他正要收页。
- 代价：访客一个接一个地来，这一页的样子就要等他们之间空出一会儿才抠得出来（和 v0.33.1 里走得太快的访客一样）。那之前这一页照旧按人收。
- 顺手改的一处：第一个来的人拿到的要是短缓存里的那一份（没有重新收），没有新的记录可抠。以前记成抠失败（`nothing`），进十分钟的那一段冷却；现在不算失败，这一页当作还没有人来过，下回有人重新收了这一页再抠。让路多了以后这一种常遇到：让了路紧接着来的那个人，拿到的多半就是短缓存里的那一份。
- 测试：`unit/roles.test.js` 多两条（等满了为他收页，后台让路，之后别的后台收页也等他；短缓存里的那一份不算抠失败）；新文件 `e2e/edge-wait.test.js` 一条（两个真人：第二个人拿到的是为他收的页，这一页的样子记成让路了）。`e2e/edge-main.test.js` ②、`e2e/edge-queue.test.js` ①里“等样子有了”的那一步跟着改：走得快的访客让了路之后，再打开一次、停在上面等它抠出来。`docs/EDGE.md` 多一条、环境变量多一行。

# v0.34.0

一个人的页收完可以冻着留一小会儿，留给他的下一次收页：跨页的点击、输入不用每一下都重新打开、重新等页面静止。

- 为什么：访客带着操作的下一次请求，引擎都要重新开一页、打开源站那一页、等它静止、对骨架，2.5 秒上下；页面已经开着、不用重新打开的那一遍只要 0.3 秒左右。
- 引擎库（缺省关着）：选项 `keepAliveMs`（`0`：不留）、`keepAliveMax`（`8`）。宿主调 `sess.keep()` 把收完的一页留下；任务里给 `key`（这一页是谁的）和 `again: true`（接着用这个 `key` 留着的那一页）。`CaptureSession.lastSnapshot()` 是这一页最近拍成的那一张。`capture()` 从来不留。
- 约束，每一条都有用例：
  - 留着的页是冻住的（`Page.setWebLifecycleState`）：不跑脚本、不发请求，样子停在拍完最后一张的那一刻。它不会拿上一次的任务号去要数据，也不会自己变。
  - 只交给同一个 `key`：别的 `key` 来要同一页，开的是新页。
  - 到时间就关；同一个人同时只留一页；同时留着的页到了 `keepAliveMax`，先关留得最久的。
  - 新来的收页不等着它：页数到了 `maxConcurrent` 先关留着的页，留着的都关了还满才回 `LIMIT`。上限没有调大。
  - `engine.close()` 把留着的页一起关掉。浏览器断过、解冻不成的那一页不用，关掉重新开。
- 计数多三个：`reused`（接着用了留着的那一页的次数）、`keptClosed`、`kept`（此刻留着的页数，算在 `active` 里）。
- 收 DOM 的服务：`RBI_KEEP_PAGE_MS`（缺省 20000；`0` 关掉）、`RBI_KEEP_PAGE_MAX`（缺省 8）；`hello` 里多 `collector.again`，`release` 里多 `keep`。接着用的时候，停在要的路径上就不打开、不等、不拍——第一张就是它冻起来之前拍的最近那一张（回话里带 `kept: true`）；停在别处，或者宿主说 `collector.fresh`，先打开过去、从头做起。
- 边缘：访客自己的页收成功才说留。没登录的人、为抠样子收的页、出错或超时的收页不留。带着操作的下一次请求接着用（`again: true`）；浏览器的前进、后退回到刚离开的那一页，上一次那一份原样再给他，不找引擎（没在这一页上做过操作的才这样给；边缘手里留着的这几份有上限）；整页打开、刷新、点链接再去，要的都是新的。引擎开在边缘自己进程里时（`RBI_ENGINE=local`）读同样的两个环境变量。
- 固定脚本交来的操作是从这一页新打开算起的一整串。边缘记着他留着的那一页停在哪儿、替他做过哪几个：接得上就只做还没做的；接不上、要换页，或者他手上是填好的页，先把那一页重新打开，这一串从头做一遍。结果和不留页的时候一样。
- 文档：`docs/API.md` 多一节“留着的页”；`docs/PROTOCOL.md`、`docs/EDGE.md` 跟着改；`docs/standing.md` 多一节“页短留”——写明这不是按人留浏览器，和它的上限。`index.d.ts` 多 `keepAliveMs`、`keepAliveMax`、`key`、`again`、`keep()`、`lastSnapshot()`。
- 测试：不启动浏览器的多 13 条（引擎的调度 9 条、对话 3 条、最近那一张 1 条）；真浏览器多 8 条（引擎库 5 条、收 DOM 的服务 1 条、边缘一个新文件 `e2e/edge-keep.test.js` 2 条）。整套环境里“留页”和线上的缺省一样开着。

# v0.33.1

后台收样子不再和访客抢浏览器。

- 边缘为抠样子在后台再收的那几次（第一个来的人收完之后抠这一页；操作之后落地的一页；只是去了另一页的点击；模板账号预先收），以前是访客刚拿到页面就开始，和访客紧接着的下一次收页抢同一个浏览器。录屏对比里撞上的一次：访客这一页本来 2.5 秒能收到，等了 6 秒多。
- 现在访客在用的时候（有请求还没回，或者刚拿到页面不到 1.5 秒）后台不开新的收页；一个后台任务收到一半访客又来了就停；后台那一次已经开跑了、访客紧接着要收页，那一次当场停下，页马上放开。停下的都过 15 秒再来。让路不算抠失败，不动那条越等越长的阶梯。
- 走得快的访客：他一页接一页地打开，每一页的样子刚开始就让给了下一页；要等他回到这一页、停一停，才抠得出来（那之前这一页照旧按人收）。
- 不能饿着：每个后台任务开门之前最多等 30 秒，等满了照样开；等满了才开的那一次和它后面的几步不再让路——访客一个接一个的时候每一步都让、下一回又从第一步重来，样子就永远抠不出来。
- 挂着等的（同角色同页，第一个人触发的那一次）：这一页有人等着时，开门不再等那 1.5 秒，手里没有没回的请求就开——他等的就是这次收页，再让他多等这一段没有道理。
- `edge/lib/roles.js` 多一个 `begin()`：边缘在访客每一次要页（`pageFor`）开始时调它，结束时 `end()`。这一页的样子正在收时，这个请求 `park()`——他等的就是这一次收页，不算“访客在用”；不然就成了后台等访客、访客等后台。
- 多一个 `stopBackground()`：边缘在访客的请求真要用引擎（开始收页）之前调它，后台正在收的全部叫停。只在两步之间停还不够——访客停了刚过 1.5 秒再点，后台那一步已经开跑了，照旧和他的收页抢。
- `service/channel.js`：放手（`release`）不再排在别的消息后面，来了就收这一页。以前它排在开页、等页面静止的后面，边缘叫停后台的一次收页要等这一步走完才生效。顺手补上一个漏洞：等着开页的时候边缘放了手，开出来的那一页以前没人关（在收的数里多占一个），现在照样关掉。放手打断的那一步不记成收页出错。
- 计数里多两个：`bgRenders`（后台为抠样子收的那几次。它们什么时候发生不看访客，数“访客触发了几次收页”时把它减掉）、`bgStopped`（给访客让路停下的那几次，不算收页失败）。
- 三个时长可以用环境变量调：`RBI_SHAPE_QUIET_MS`（1500）、`RBI_SHAPE_GATE_MS`（30000）、`RBI_SHAPE_YIELD_MS`（15000），见 `docs/EDGE.md`。测试里把第一个和第三个调短（100 毫秒、200 毫秒）。
- 顺手：`lib/page-helpers.js` 里十来处还在说旧网关（`server.js`、`cssProxyRewrite`、`proxyAsset`）、说“补丁下发”、说“样式表以原始字节下发”的注释，改成现在的说法；上一版删掉 body 计算样式时留下的注释去掉。只动注释。
- 测试：`unit/roles.test.js` 多七条（等访客空下来才收；最多等多久，等满了才开的那一次不再让路；要再收一对的页在访客一个接一个时也走得完；让路之后再来；等着样子的那一个不让路；他也不等安静期；访客要用引擎时后台正在收的那一次当场停下，过后再来）。新文件 `unit/channel.test.js` 四条：放手不排队。真浏览器 `e2e/edge-main.test.js` 第 ① 步改成访客回来再打开一次、等这一页的样子有了再开下一页（其余断言没动）。`docs/EDGE.md` 多一条。

# v0.33.0

拍一张文档（`snapshotReal`）只算引擎读的那几样。

- 引擎从页面拍出来的那一份里只取十个字段：标题、正文、样式、文档和 body 的 class / 属性 / 行内样式、文档类型。页面脚本另外每拍一张都算一遍、却没有人读的几样删掉了：
  - 旧镜像的“布局对账”候选：给最多 240 个元素各量一次尺寸、读一次计算样式、查一次动画；
  - “像素直出”的整页截图切条带（`wantFrame`）：引擎一直传的是 `false`，这一支没有走过；
  - 样式集合签名（`cssSig`，连带每拍一张数一遍所有 `<style>` 的字数）和样式诊断（`window.__xyCssDiag`，连带用正则扫一遍整段样式）；
  - 滚动容器列表、body 的计算样式、body 的编号、滚动位置。
- 这些都不在 `dom-snapshot` 的字段里（`docs/PROTOCOL.md`、`service/channel.js` 的 `SHOT_FIELDS`），宿主看不到。
- 不绘制的那一张构造样式表，以前靠 `cssSig` 每拍一张顺带确认还在；现在在 `setPaint(true)` 里确认（引擎每次拍之前调它）。
- 页面的 `window.__xy` 上只剩 `snapshotReal`、`setPaint`、`find`、`idOf`（画布那一段按编号记画布）。`sanitizeClone`、`sanitizeData`、`pathOf`、`cssSig`、`scrollers` 不再挂出去；引擎不再往页面写 `window.__xyDpr`。
- 元素编号的分配次序没有变（删掉的几样都是整棵树走完之后才算的）。回放操作按编号找元素，这一点不能变。
- 顺手改掉上一版留下的几处注释：说到已经删掉的函数的，说“下一帧补丁”的。`lib/page-helpers.js` 1491 行、103 KB → 1351 行、95 KB。
- 测试：`e2e/engine.test.js` 那一条多断言页面的 `window.__xy` 上只有这几个。
- 这些是页面脚本内部的函数和全局量，不在包的接口里。自己取用过它们的宿主要知道它们没有了，所以升次版本号。

# v0.32.1

访客页面里两处会出未捕获的错的地方。

- 页面脚本 `edge/public/rbi.js`：换 DOM 的时候，进度条和提示条跟着旧 DOM 一起没了（那两个变量被置空）；但“下一帧把进度条推到 85%”和“2.5 秒后把提示条淡出去”这两个回调读的是那个全局变量。页面回来得比下一帧还快（填好的页、刚收过的页），或者提示条还在就去了别的页，回调晚到一步，访客的页面里就多一个 `TypeError`。不影响功能（那两个元素已经不在页面上了），但是一个未捕获的错。
- 改成回调里用自己手上那一个元素、到了点先看它还是不是页面上那一个；换 DOM 的时候把提示条的定时器停掉。
- 测试：`e2e/edge-queue.test.js` 多两步，不靠机器的快慢：提示条一出来马上点一个填好的页；让每一帧都晚 2.5 秒到，再换一次页。这两步对改之前的代码是红的。
- CI 失败时的注解先给“失败的用例和断言”那一段（以前只给输出的开头，输出长的那一次看不到原因）。
- `package-lock.json` 里根包的版本号跟上 `package.json`（之前停在 0.30.0，没跟着升）。

# v0.32.0

页面里的辅助脚本去掉旧镜像留下的那一半。

- `lib/page-helpers.js` 每个新文档都要装一遍。按访客留浏览器的镜像删掉之后，里面还有一批只有镜像用得上的代码，引擎里没有任何地方调用：滚动上报、图片占位的闸门、`requestAnimationFrame` 计数、`attachShadow` 和内嵌框架 `load` 的观察钩子（它们调的函数从来没被赋值）、表单控件属性的 setter 劫持（队列只进不出）、历史记录钩子、blob 的观察者级去抖，以及 `window.__xy` 上只有旧服务端会调的几个方法（`fpMeasure`、`restamp`、`repairNodes`、`observeShadow(s)`、`observeIframe(s)`、`allDeep`、`patchesOf`、`patchOf`）。删掉：2020 行、135 KB → 1491 行、103 KB。
- 页面自己的函数因此不再被改写：`requestAnimationFrame`、`history.pushState / replaceState`、`drawImage / createPattern / createImageBitmap / texImage2D / texSubImage2D`、`HTMLInputElement / HTMLTextAreaElement / HTMLSelectElement / HTMLOptionElement` 的 `value / checked / selected`。`attachShadow` 还有收页自己的一层（给闭合的影子根登记），没动。
- 引擎给页面绑定的上报通道从三个（`__xyPatch`、`__xyScrollPing`、`__xyCanvasOps`）减到一个（`__xyCanvasOps`，画布指令流）。
- 没动的：页面不绘制、画布的指令记录（序列化时位图兜底要用它记下的状态）、blob → data:、拍一张文档（`snapshotReal`）、按编号和结构位置找元素。
- 这些是给页面脚本用的内部函数，不在包的接口里（`index.d.ts`、`docs/API.md` 都没有）。自己调过它们的宿主要知道它们没有了，所以升次版本号。
- 测试：`e2e/engine.test.js` 多一条——注入的页面脚本不改写页面自己的函数、不装镜像那些钩子、收页要用的都在。

# v0.31.0

点按不再丢，等得少一点。

- 固定脚本：手上还在忙（上一次还没回来）的时候访客又做的，以前直接丢掉——点了链接没反应、前进后退页面不跟、表单提交没下文。现在排着，完了接着发：链接只认最后点的那个（上一次要去的那一页不换上来）；点按回来之后先看一眼，他点的那个元素还在老地方、还是那个样子才替他点，不然不点，跟他说一声。
- 固定脚本：链接指着的就是当前这一页时什么都不做（以前当一次点按重放，白等一回）；去了别的页，上一页没发出去的输入不跟过去（元素编号是各页自己编的，跟过去会写到别的控件里）；样式和手上的一样就不重装（拿掉再装，整页的样式要重算两回）；手上在忙的时候鼠标是“忙”。
- 收 DOM 的服务：边缘核对骨架的那一次（`collect { id: 0 }`），第一张拍了之后页面没动过就不再等、不再拍一张，只回 `collect-done`，边缘拿第一张核对。“没动过”是拍一张的前后各读一回元素的次序、两回一样，之后再看一眼还是它，中间没有做过操作，并且没有数据请求在途或者刚回来。
- 测试：合成源站的接口可以按住不放、列表页可以带一个表单，新添 `e2e/edge-queue.test.js`（真浏览器里手上在忙的时候又点了别的）；`unit/capture.test.js`、`e2e/collector.test.js` 各多一条。

# v0.30.0

引擎收成库，边缘进仓库。按访客留浏览器的镜像删掉。

- 引擎是一个库：`createEngine(options)`，边缘要新收一页时才调用。开一页、等页面静止、拍一张没有源站脚本的文档，这一页连同它的浏览器上下文一起关掉。浏览器在第一次收页时才启动，之后的页共用它；同时在收的页有上限，到了回绝、引擎里不排队。`capture(options, job)` 是收一页就关的简写。接法见 `docs/API.md`。
- 页面的数据请求（fetch、xhr、SSE、WebSocket）不发给源站，交给宿主答复；宿主拿真凭证去取。引擎里的令牌是宿主给的替身。页面只去源站和宿主点名的几个源，其余请求（含导航、弹窗）一律拦下。
- 边缘进仓库（`edge/`）：登录、会话、真凭证、收页调度，按角色留样子（`lib/shape/` 的 common、bind、tree、publish，和 `lib/roles.js`），发出前的净化（`lib/clean.js`），样式表正文换入（`lib/cssimports.js`），访客固定脚本（`public/rbi.js`）。站点的东西只在一个配置模块里（`RBI_SITE`），例子在 `edge/site/example.js`；边缘入口、`lib/` 和固定脚本里没有站点的键名和路径。说明见 `docs/EDGE.md`。
- 收 DOM 的服务进仓库（`service/collector.js`、`service/channel.js`）：替边缘开着引擎，只挂在内部网络上。引擎也可以开在边缘自己的进程里（`RBI_ENGINE=local`）。对话见 `docs/PROTOCOL.md`。
- 边缘新增：某一页标成“按人收”（`/rbi/admin/per-person`）——有样子也不用，两个账号核对不过的页这样退回去。
- 等页面静止改了一处：读不到页面此刻的样子（页面正忙，这一读超时了）以前算作“页面没变”，页面刚打开最忙的那一会儿可能在一串数据请求中间就判成静止，拍下没画完的页；现在算“还在变”，静止只能建立在实际读到的一张上。在途的数据请求到答复交到页面手里才算完。宿主没在时限内答复，页面收到 504；收 DOM 的服务这边，边缘没答上来（太慢、连不上）不再记成“不转”。
- 留下的：`lib/page-helpers.js`、`lib/policy.js`、`lib/input.js`。输入只留收页用得着的点按、输入、选择、按键；内嵌图形（svg 一类）没有 `click()`，改成派发能冒泡的点击，外面的按钮收得到。
- 删掉的：按访客留浏览器的镜像（`server.js`、`client/`、画布指令流、帧通道、上传、热页、共看页、退出交接、显示表、渲染进程跟踪等），演示，混淆字体池，以及镜像那一套测试和工具。历史在 git 里。
- 依赖去掉 `sharp`；`puppeteer`、`ws` 的版本不变。
- 测试重排成两层：不启动浏览器的单测，和真浏览器的整体用例（引擎库、收 DOM 的服务、边缘），见 `test/README.md`。`npm run check` 另核语法、站点专名不进通用代码、对话两边认同一组消息。

# v0.28.0

- 声明式 closed shadow 模板位图兜底：<template shadowrootmode=closed> 由 HTML
  解析器直接挂载（不调 attachShadow、无回调）——引用截获无效。识别谓词（无
  light 子树内容/无 open 影子根/不在 closed 注册表/自身无可视盒样式/尺寸
  16~3000px）在 stamp 并行游走中非破坏式标记（data-xy-elbit + 源站计算尺寸
  为 min 尺寸；位序对照数组会因 clone 剥 script 错位一格——实测 #gap 标记
  落到 #outer-button，min-height:1200 撑坏布局，已由回归套件拦截）。位图经
  startCanvasWatch 的 region clip + 帧差跳过通道推送（elbit 变化后 ≥500ms
  节流；fresh 旁路 rAF 门保证首拍），客户端以 backgroundImage 叠加、获得
  真实内容时自动清除。XY_ELBIT=0 可整体停用（兜底开关）。
- gen-cshadow 扩 6 断言：parse 期/注入后 closed、交互视觉回路、声明式宿主
  占位、位图首拍、CSS 动画翻转跟随。
- RUM 心跳 grep 竞态缓冲（beacon 落盘 2s）。

# v0.27.0

- 合并准入修复：上传原始分块降至 32KiB，增加会话总量/并发/空闲超时及文件数预算；跨源 iframe Node 抓取改为显式宿主白名单并复用字段过滤；移除业务模式重试与浏览器预热，保留首次失败；补 64KiB 以上与 8MiB 上传 SHA-256、默认拒绝及字段过滤回归，同步消费端锁文件版本。

- closed shadow root 定案（可观测范围扩到规范极限）：attachShadow 补丁经
  evaluateOnNewDocument 在页面脚本前安装（parse 期创建的 closed root 也进
  注册表）；序列化以声明式 shadowrootmode=closed 内联；客户端统一
  parseHtml（div+setHTMLUnsafe——template 惰性片段中的声明式 shadow 在插入
  时不被处理，补丁路径闭盒丢失的根因）。残余不可观测：声明式 closed 模板
  （HTML 解析器直接挂载无回调），按需走位图兜底。
- 修复历史空引用：window.__xyObserveShadow 在 attachShadow 包装器中被调用
  但从未赋值——注入后创建的影子根（含 closed）一直没挂 observer。
- 有声媒体定案（用户激活语义下完整跟随）：访客在镜像内真实点击后
  dom-props.media 的不静音 play() 被自动播放策略放行；会话内零交互即自动
  播放的有声媒体为策略硬限制（静音跟随仍可用）。
- 基准扩到 11 case：+gen-cshadow（parse 期/注入后/交互视觉回路四断言）
  +gen-media-audio（不静音播放/进度/暂停四断言）。
- tools/aggregate-rum.cjs：自然访客 RUM 周度复评工具（网关日志聚合）。

# v0.26.0

- 跨源 iframe 动态刷新通道：prepareXframes(force) 周期重抓（XFRAME_REFRESH_MS
  默认 15s），内容变化才推宿主 outer 补丁（客户端整替 iframe，srcdoc 随新内容
  到达）。基准 tick 路由（每 5s 换版本号）断言镜像内版本跟随变化。静态快照
  语义升级为周期跟随；postMessage 双向驱动仍为快照（记录）。
- RUM 生产基线扩样：18 会话/41 报告/7 视口——交互到视觉延迟 p50 16.6ms /
  p95 17.6ms（约一帧），帧时间 16.7/16.7ms 全会话 60fps 锁帧。

# v0.25.0

- 跨源 iframe 同源化（此前占位块）：服务端代理抓取（6s/512KB/text/html，
  失败回退占位）→ 页内 sanitize（剥 script/事件属性，资产改写为
  /m/x/<secret>/<b64(origin)>/path）→ srcdoc 内联。会话作用域资产代理 /m/x：
  secret 每会话随机、origin 注册表只收本会话实际嵌入过的源（防开放代理/
  SSRF），扩展名/响应类型限制与 /m 一致。基准 gen-xiframe 三断言（srcdoc
  非占位 / 内容真实渲染含图片经代理加载 / script 剥离）。
- Vikunja CI 冷启动加固：app DB 写路径预热 + 镜像首 WS 会话预启动 + 客户端
  失败模式重试一次（冷 runner 偶发红的根治）。

# v0.24.0

- 虚拟列表平移 diff 泛化（LCS 编辑脚本）：纯平移检测之外增补 kidKeep/kidIns
  ——规范化子串整数化 O(n·m) DP（n,m≤64），keep=旧序索引、ins=[新序位置,
  原始 html]，编码比整窗省 30%+ 才启用，仅元素子节点容器；客户端按新序重排
  并复用保留节点（不重建），校验失败按 patch-miss 重同步（宁重不错）。
  覆盖窗口边界/混合批次形态（此前回退整窗 inner 的余量）：慢滚补丁
  4.1→2.6KB/步，较 v0.22 基线 14.8KB/步累计 5.7×。

# v0.23.0

- 虚拟列表窗口平移 diff（先量化后动工：改造前慢滚实测 14.8KB/步）：inner 补丁
  与上次子元素序列比对（规范化串剥离 data-xy-id——整窗重建 id 必变），命中
  下移/上移形态发 {delHead,append}/{prepend,delTail} O(增量) 补丁，不命中回退
  整窗；补丁去重同步用规范化串。实测慢滚 14.8→4.1KB/步（3.6×），基准
  vlist_shiftdiff 断言 ≤5KB/步。RUM 生产基线（6 会话/24 报告：交互到视觉
  p50 15.6ms/p95 17.4ms，帧 16.7/16.8ms 60fps 锁帧）入档 FIDELITY.md。

# v0.22.0

- WebGL/位图画布自适应快档：可见且动画中的画布捕获节奏 450ms→120ms tick
  （实测 ~6.3 次/秒，此前 ~2.2）；静止画布指数退避不变（零流量）；离屏
  画布可见性门控不变（零捕获）。配套：忙守卫防 tick 重入、rAF 门改相邻 tick
  差分（去掉 260ms 阻塞窗）、捕获列表 600ms 缓存、每秒捕获总数预算 ≤12 封顶
  CPU。基准 gen-canvas 新增帧率断言（动画位 ≥4 次/秒、静态位 ≤2、离屏位 0）。
- FIDELITY.md：WebGL 从"已知边界"改为 D6 实测达标。

# v0.21.0

- 真实会话 RUM：客户端采集 240 帧滑窗帧时间（p50/p95）、交互到视觉延迟
  （交互发送→首个被应用的下行消息，p50/p95）、按消息类型字节与快照/补丁计数。
  首拍即报、此后 10s 随 ping 心跳下发（服务端 [rum] 日志），pagehide 时
  sendBeacon POST /rum（[rum-beacon]，≤8KB 收口）；window.__xyRum 可外部抓取。
- 基准新增 gen_rum 断言（会话必须产生 RUM 日志）。
- 生产首批真实会话数据（:81/:82 经 ingress）：帧 p50/p95=16.7/16.7ms（60fps
  锁帧）、交互到视觉延迟 16.6-17.5ms（约一帧）。FIDELITY.md 记录为优化基线。

# v0.20.1

- 修正 body 继承 pin 的 line-height 语义：计算值绝对 px 会把源站"无单位比值"
  压平（14px 子元素源站 21px、镜像 24px → 表单区整体 +3px 漂移，实测 password
  top 462.3→465.3）。改为比值（计算 px ÷ body 字号；normal 保持 normal）后
  表单区元素 rect 与源站逐项全等；生产像素 diff 0.214%（仅剩标题字形边缘
  2 条 4px 亚像素带，几何与颜色无差）。FIDELITY.md D3 维度据此定案 ✅。

# v0.20.0

- body 继承样式还原：快照携带源站 body 的可继承计算样式（字体/颜色/字距等
  9 项）钉到镜像根——裸元素不再继承客户端外壳样式（此前未显式设置的属性
  落到外壳主题色/字体，观感偏差与文本度量偏移成因之一）。
- 带宽实测基线（真 payload）：deflate 生产登录快照 216.8KB→35.9KB（6.04×，
  zlib L3）；虚拟列表（1 万行/20 行窗口）每滚一窗补丁 ~0.85KB（压缩前）。
  tools/measure-deflate.cjs 探针 + gen-vlist 基准 case 固化测量。
- 基准扩到 8 case：+虚拟列表（滚动换窗功能断言 + 每滚补丁字节数）；
  gen-style 增 body 继承断言；editor 增键盘型应用首字符回显 RTT 记录。

# v0.19.0

- 分歧检测自愈（Timelapse/Dolos 思想）：ping 携带镜像元素指纹（剔除引擎自建层
  与源站 script/spacer），与源站比对漂移 >max(2,2%) 持续两拍且距上次自愈 >10s
  时自动全量重同步——把"镜像悄悄坏了"变成"自愈+可观测"。
- HTML5 拖拽：镜像 dragstart/over/drop/end 合成到源站（DataTransfer 携带
  text/plain 载荷，over/drop 按坐标命中）；本地 preventDefault 保源站唯一事实源。
- 触摸转发：touchstart/move/end 触点 → CDP dispatchTouchEvent，本地
  preventDefault 防合成鼠标双事件（移动端访客手势语义）。
- 焦点同步（focus-sync）：源站程序化聚焦（autofocus/校验定位）镜像跟随；
  访客文本输入中不抢焦点。
- 多选 select 程序化改态：option.selected setter 劫持，以所属 select 为主体
  并入 dom-props.sel（修复 sel 独立下发时客户端不应用的嵌套分支缺陷）。
- WebGL 位图捕获可见性门控断言锁定（off 屏动画画布零捕获）。
- 基准新增 gen-dnd case（拖拽/触摸/焦点/自愈四断言），forms 增多选程序化改态
  断言，canvas 增离屏门控断言——7 case 全绿；全量回归 12 组通过。

# v0.18.0

- 同源 @import 服务端递归内联（cssInlineImports，深度≤3）：镜像首帧样式完整，
  客户端无需二次往返拉 import（跨源 @import 原样保留）。
- 媒体状态同步（dom-props.media）：play/pause/seek/音量经媒体事件捕获并随
  dom-props 下发，客户端静默跟随；有声播放受自动播放策略限制为已知边界。
  基准以静音 WAV（JS 构造）端到端断言 play/seek/pause。
- 选区镜像（dom-sel）：镜像内容在 shadow root 内、文档级 Selection API 无法
  跨边界设置（实测）——服务端下发 Range.getClientRects 页面坐标矩形，客户端
  在 .xy-body 内绝对定位高亮层，随镜像文档流滚动。
- 带宽·cssSame 快照：SPA 路由切换的导航重拍不再重发相同 css（实测生产登录流
  仪表盘重试快照 283KB→20.8KB/份，单次导航省 ~790KB 压缩前）；hello/恢复握手
  后必发全量。
- 带宽·WS permessage-deflate（阈值 512B）。
- 带宽·补丁粒度（DiffSync 思想）：文本节点级 {id,ti,text}（characterData 只发
  文本）与追加型 {id,append}（纯末尾新节点只发增量，同 sanitize 路径）；同父
  移动到末尾也是 add-only 记录，以"ID 注册表未登记"判别真追加，既有节点移动
  回落 inner 保正确（node-id 回归实证）。
- 基准新增断言：媒体 play/seek/pause、程序化选区、追加流+首行原位改文本、
  程序化表单态；新增流畅度基线输出（帧时间 p50/p95，不计入判定）。
  保真模型与差距分类落档 docs/FIDELITY.md（六维度+文献映射+分阶段路线）。

# v0.17.0

- 通用性基准 verify-generality：六类业务形态（表单全形态+程序化改态/富文本与键盘
  应用/响应式图片与媒体属性/固定栏+内层滚动+弹层+原生 dialog/动态样式 @import 与
  adopted 与后挂 link/2D 画布+WebGL+2000 行大表）以源站↔镜像等价断言回归，
  逐 case 断言走"服务端真实状态回显"黑盒出口。
- 相对路径资源改写：fixUrl 对无根斜杠的相对地址按文档基址解析后统一走 /m 代理
  （此前仅根绝对/绝对源站地址——相对 src 404）；srcset/imagesrcset 多候选逐项
  改写；CSS image-set("x.png" Nx) 引号串二次扫描覆盖。
- contenteditable 键入同步（kind `ce`）：客户端本地原生编辑保流畅，内容 120ms
  节流整体回传，服务端 setInnerHTML+派发 input；iframe 内同路径。
- 键盘分派上移 document 捕获层：合成 pointer 事件不产生原生聚焦，焦点常留
  body，keydown 不过 shadow root——键盘型应用（终端/游戏/canvas/页面级快捷键）
  的字符与功能键此前全量丢失。焦点在输入控件/富文本时仍走本地编辑+值同步
  （防双输入），并补发 keyup（按键状态类应用需要）。
- 程序化表单态捕获（rrweb 同款原型 setter 劫持）：源站 JS 直改 checked/value
  （全选/过滤器/回填）不触发 MutationObserver，此前镜像永久丢态。原型 setter
  包装捕获，60ms 合并 last-write-wins 下发 dom-props，客户端静默应用（焦点中
  元素的 value 跳过防打断）。
- PROTOCOL 0.17.0：dom-props/ce/key text 文档化；check.js 收录新 fixture。

# v0.16.0

- 同内容快照去重：服务端导航后 +600ms/+1500ms 兜底重拍在静态页上产出字节级相同
  的快照，客户端整树重建三连即"页面像刷新了 3 次"。css+html 与上次完全一致的
  快照跳过重建，仅跟随滚动/标题；内容变化路径不变。
- 快照 CSS 按文档序收集：此前 style 全量前置 + link 后置会翻转同特异性规则的
  级联胜负（运行时注入的 <style> 覆盖被 <link> 反杀）；adopted 样式表按规范
  排在其余作者样式之后。
- CSS url() 与资源 URL 代理改写收口：相对 url() 按其所属样式表地址解析后统一
  改写为 /m 代理（此前仅根绝对路径），webfont/背景图不再因客户端相对地址 404
  回退系统字体（观感差异的来源之一）。
- 多源会话资产路由：x-rbi-origin 白名单会话的资源以 /m/o/<base64url(origin)>/
  path 下发，代理按该段路由到对应白名单源站；短式 /m 固定路由 ORIGIN_URL。
  PAGE_HELPERS 按会话注入源站前缀（origin 占位符），同一网关可同时镜像多源站。
- 新增回归 verify-assets（短式/多源改写与路由、未白名单 403、级联顺序、快照
  去重 3→≤1）与 tools/check-helpers.cjs（注入代码语法校验）；CI 接入。

# v0.15.0

- adoptedStyleSheets 追踪：构造样式表（new CSSStyleSheet + adopted）对 style/link
  观察器不可见——快照并入 cssRules 规则文本，1Hz CSS 指纹改为逐规则内容哈希
  （replace/replaceSync 改内容不改规则数也能触发全量重同步）。
- 输入值掩码（maskInputTypes，默认关闭）：命中类型的输入值以等长 * 下发，
  hidden/password/file 的整体剔除语义优先；交互不受影响（客户端本地输入为真实值），
  掩码只作用于服务端下发侧。demo 以 MASK_INPUT_TYPES 环境变量配置。
- 新增回归 verify-enhance（adopted 收集/内容变化重同步/掩码等长断言）；
  CI 接入 0.12-0.15 全部六组新回归（node-id/longtail-p0/shadow/iframe/canvas2d/
  enhance）与证据上传；check.js 收录全部新 fixture 脚本编译。

# v0.14.0

- Shadow DOM：open 影子根以声明式 <template shadowrootmode> 内联（客户端 setHTMLUnsafe
  解析重建，innerHTML 已不解析声明式影子 DOM）；attachShadow 补丁覆盖注入后新建组件，
  现存影子根每快照兜底观察；影子内变化上溯最外层宿主重发 outer。修复产品级 shadow
  retargeting 缺陷：事件穿出影子边界时 e.target 被重定向为宿主，影子内输入此前永远
  不同步——所有输入类监听改以 composedPath()[0] 取真实目标。
- 同源 iframe：内容序列化进 srcdoc（同一 sanitize 与 /m 资源改写），客户端在 iframe
  文档挂同一套转发监听，元素 id 与主文档同一空间；iframe 内指针坐标按 frameElement
  链换算主视口。跨域 iframe 显示等尺寸占位块（不转发，文档声明）。
- canvas 2D 指令流：注入后创建的 2D 上下文记录绘制指令（方法/样式/渐变定义+色标/
  图像/ImageData 序列化），60ms 合并以 canvas-ops 下发，客户端同序重放（图像加载完成
  整环重放）。不可序列化画布、注入前上下文与 WebGL 回退位图捕获；canvasStream:false
  可整体关闭。渐变经 create*+addColorStop 指令与 @g 索引引用重建。
- 新增回归：shadow（声明式影子/影子内点击输入/延迟挂载/影子 canvas 捕获 5 步）、
  iframe（srcdoc 内联/iframe 内点击输入/跨域占位 4 步）、canvas2d（双模式像素/动画/
  带宽对比）。既有 node-id/P0/scroll/select/data-boundary/Vikunja 回归保持绿。

# v0.13.0

- IME 中文输入：客户端 compositionstart/update/end 镜像到源站——组合期 CDP
  Input.imeSetComposition 写入候选串（远端可见拼音过程），上屏 CDP Input.insertText；
  组合期间抑制普通 input 值同步，拼音串不会作为最终值写进源站字段。input/textarea
  覆盖，contentEditable 暂不覆盖（文档声明）。
- 镜像文件上传：本地 File 经 WS 分块（≤48KiB）上行，服务端按宿主配置校验扩展名
  白名单与大小上限（upload.maxBytes 默认 8MiB），落会话私有临时目录（basename 收口）
  后经 CDP setFileInputFiles 交给源站字段并派发 change；会话结束临时目录整体删除。
- 镜像文件下载：Browser.setDownloadBehavior(allow)+eventsEnabled，Page.enable 后订阅
  downloadWillBegin/downloadProgress；文件落地会话临时目录，完成后 ≤48KiB 分块下行并
  立即删除服务端副本，客户端 Blob + a[download] 保存；basename+目录包含校验防逃逸，
  超限/取消走下行 error（download.maxBytes 默认 32MiB）。
- 新增配置 upload/download（options 校验 + index.d.ts 类型）；协议文档同步
  composition/composition-commit/upload-*/download-* 消息。
- 新增回归 tools/verify-longtail-p0.cjs：IME 合成期回显与上屏断言、上传回环
  （客户端 File → 远端页面读到同名同内容）、下载回环（内容逐字校验）；CI 接入
  tools/verify-docker-longtail-p0.sh。既有 node-id/scroll/select/data-boundary/
  Vikunja(direct,dom,frame) 回归保持绿。

# v0.12.0

- 节点 ID 体系替换索引路径定位：源站序列化时按 WeakMap 双向映射分配递增数值
  id，镜像元素以 data-xy-id 携带，快照带 bodyId。元素移动/插入/删除后 id 不变，
  列表重排/相邻插入不再引起路径漂移（参考 rrweb Mirror 思路重写）。
- 补丁（inner/outer）、输入定位（input/change/click）、鼠标锚点（aid/ax/ay）、
  内部滚动容器（{id,top,left} 对象条目）、canvas 元素捕获（canvas-tile id）
  全部改按 id 命中；path 字段并行下发仅作过渡回退，下一版本删除。
- 客户端镜像维护 id→元素映射，结构替换时同步注销/登记子树 id；聚焦补丁挂起
  判定由路径前缀改为 DOM contains。
- 新增回归：tools/verify-node-id.cjs（插入/移动/更新/删除混合序列后补丁按 id
  命中、零 patch-miss、镜像元素携带 data-xy-id），CI 接入
  tools/verify-docker-node-id.sh；既有 scroll/select/data-boundary 回归保持绿。

# v0.11.0

- 增加实际 npm tarball 独立消费端的真实 Chromium 业务、恢复及关闭验收：移除源码运行目录并禁用 NODE_PATH 回退，核验包与安装文件哈希，保留消费端锁文件；异常产物负对照、活动会话关闭、浏览器回收和宿主 HTTP 存活检查接入 CI，不修改公共 API 或库默认配置。
- 完成两轮反序 memory/disk 各三十轮对照，保留四组预算失败结果；补 V8 页池/帧长度独立诊断及关闭额外诊断的 semi-space 参数对照，宿主显式 semi-space=4 通过 30/30 原内存预算和 Vikunja 核心/恢复验收，不修改库默认 allocator、GC/cache 或公共 API。
- 增加 frame 内存增长的离线分析、可选 sample/GC/checkpoint 落盘与指定轮次映射快照；校验落盘完整性及冻结观测参数，保留原预算和默认探针模式，尚未运行新模式长测或证明内存改善。
- 修正真实业务回归的 select 旧句柄竞态：在一次浏览器任务中重新定位并派发选择事件；保留离线节点负对照，不重试业务或放宽持久化断言，document/Shadow DOM 回归接入 CI。
- 增加 jemalloc 候选宿主三十轮续测及公开 API 真实业务验证工具：900 次操作通过，原 64MiB 正常回收预算仅通过 17/30 轮；独立记录末尾 GC、映射/V8 摘要与浏览器 allocator 隔离，不修改库默认配置。
- 增加同镜像 glibc/jemalloc 宿主配置与匿名映射对照：各十轮共 600 次操作通过，正常回收内存预算分别通过 1/10、10/10；补独立 trim 后映射、真实分配预检和 Chromium 未继承 preload 检查，候选配置十轮结果不代表更长运行通过。
- 增加候选宿主配置的三十轮回收续测工具及可选 glibc Node-API 诊断，记录全部 arena 统计、smaps 和末尾 GC/trim 独立对照；900 次操作通过，正常回收预算 0/30 轮通过，末尾 trim 确认约 41MiB 可归还驻留；正常轮次保持原内存预算，不在包入口加载或编译原生探针。
- 增加 frame 内存归属调查：四组各十轮生命周期对照、heap/external/cgroup/sharp 采样及独立分配器补充组；强制 GC 与关闭缓存不能解决匿名驻留，不修改宿主的默认全局配置或放宽回收预算。
- 修复 frame 首张差分帧已包含操作结果时仅建立基准、不下发更新的缺陷；首次/尺寸变化基准按完整视口 tile 发送。受控旧版负对照及修复后真实像素回归完成，加入 CI。
- 增加 1/3/6 会话的 DOM/frame 合成容量矩阵、冻结预算、独立压测容器、cgroup 采样和机器可读汇总；12 组功能检查通过，修正观测器后完整重跑，frame 单会话一轮及 3/6 会话回收后匿名内存超预算，保留失败判定，不调整默认会话上限。
- 修复主动撤销后客户端仍显示恢复中并反复重连：WS 使用 4001 / SESSION_REVOKED，客户端清空恢复 token、冻结交互并停止重连；关闭握手最多等待 1 秒后强制回收，新增无响应对端回归。
- 增加合成宿主 DOM/frame 真实 Chromium 注销回归，验证旧凭据和 token 拒绝、同身份在线/保留会话及待握手连接关闭、单会话撤销、页面与子进程回收和业务不重放；脚本及证据上传接入 CI。
- 新增 revokeSession(token) 与 revokeIdentity(identity)，宿主可撤销在线/断线保留会话及同身份待握手 WS；恢复 token 立即失效，等待初始化和资源清理，停止后续排队指令派发。新增本地 HTTP/WS、替身浏览器与打包接口回归；后续新连接仍由宿主鉴权决定。
- 新增可选 getSessionIdentity 同步宿主回调，在 WS 升级前拒绝无效身份，并把已验证的用户/租户键纳入恢复 scope；客户端身份字段不参与判定。未配置时保持匿名 Demo，HTTP 鉴权及活跃连接撤销仍由宿主负责。
- 增加跨用户、跨租户、已撤销身份及原用户恢复的单元测试和本地真实 Chromium 对照，检查业务提交不重放。
- 新增合成数据下发边界验收，区分 DOM/frame 的初始快照、更新及增量补丁，并检查静态资源响应；保存独立源站事件，默认和显式属性剔除两种配置接入 CI。
- 隐藏 input 的 value 不再下发；新增 redactAttributes 精确属性名列表，覆盖镜像快照、补丁及 html/body 元数据，不改源站值或删除交互节点。不提供隐藏文本、CSS、资源正文或像素敏感信息的自动识别。
- 将仓库定位为 Node.js 依赖包，公共入口导出 `createMirror(options)` 与 TypeScript 类型；引入包不监听、不启动浏览器、不注册进程信号。
- 实例提供 `handleRequest`、`handleUpgrade` 和幂等异步 `close`；配置及会话状态按实例隔离，关闭等待晚启动浏览器并回收会话定时器，不关闭宿主 HTTP 服务。
- 原有独立启动迁入 `demo/server.js`，保留 `npm start` 和 Docker Demo，环境变量由 Demo 读取；直接 `node server.js` 不再启动。
- 增加最小宿主、迁移与职责文档，以及包导入、生命周期和实际 tarball 安装集成检查；现有浏览器回归脚本改用 Demo 入口。
- 本次未内建用户系统或完成浏览器安全加固；身份绑定依赖宿主提供已验证身份，不改变镜像协议与编码算法。

# v0.10.1

- frame 差分条带复用已解码 RGBA，减少逐块 PNG 解码；输入 base64 只转换一次。
- 仅对无额外元数据的普通 8-bit RGB/RGBA PNG 使用快路径；透明键、色彩元数据、灰度及调色板等继续走原管线，保持颜色、alpha 和编码参数。
- 新增 RGB/RGBA 像素一致、透明键及其他 PNG 回退回归；保留源 PNG 路径用于性能对照。
- 增加单会话分段性能、PNG 回放及实际画布标记的调查工具和证据报告；PROFILE 默认测量生产路径，调查结果不代表整体业务加速或容量验收。

# v0.10.0

- 短时 WS 断线恢复：默认保留原独立浏览器 60 秒，恢复凭据仅存当前页面内存，恢复全量同步完成后才开放操作。
- 断线期间不缓存重放业务命令；已提交但未显示确认的结果由服务端全量快照校正。恢复表单运行时值与滚动位置，密码/文件不回填。
- 同账号页面保持独立会话；保留会话计入容量，过期、release 或浏览器退出后清理。过期提示手动重新开始，不自动新建。
- 新增会话生命周期单元测试与隔离 Vikunja DOM/frame 恢复回归，覆盖草稿、确认丢失、并发隔离和过期重建。
- 新增 SESSION_GRACE_MS（默认 60000，范围 0–300000）。客户端与服务端须同步升级；刷新、进程重启及持久会话不在恢复范围内。

# v0.9.0

- 新增固定 Vikunja 镜像的本地隔离业务验收脚本，覆盖直连、DOM、frame 的登录、创建、修改优先级和完成，使用独立 API 读取验证持久化。
- 同步 select 的运行时选中状态，避免服务端已保存、镜像仍显示默认选项。

- 元素路径改为 children 索引，修复 Vue 注释、空文本和相邻文本导致的路径漂移；与 0.8.x 路径不兼容，服务端和客户端须同步升级、重新连接。

- 将真实浏览器滚动回归接入 CI，使用 internal Docker 网络并自动保存证据、清理容器；增加分阶段验收路线图。

- 修复 DOM 模式滚动后首次点击可能丢失：pointerdown 前同步页面与目标祖先容器的当前滚动位置，沿用服务端串行队列先滚动再派发鼠标事件；输入聚焦使用 preventScroll。
- 增加真实浏览器回归用例，覆盖可见按钮、页面滚动和内部容器滚动后的首次点击。

# v0.8.4 — 交付与边界整理

- 更新 Puppeteer/ws/sharp 和对应浏览器基础镜像，Node 要求调整为 22.12+。
- package 版本对齐，声明并锁定 Puppeteer/ws/sharp 依赖；Docker 使用 npm ci，移除失效 setup 入口。
- 静态资源代理限制同源和无凭据 URL，拒绝重定向，增加超时和 nosniff。
- x-rbi-origin 改为显式 RBI_ALLOWED_ORIGINS 白名单，WS 上行限制为 64 KiB。
- 修复 frame 截图失败分支错误引用服务端 window、快照视口尺寸未跟随 hello。
- 移除输入值调试日志及 meta 中直接发送的源站 URL，忽略非对象上行 JSON。
- 重写 README、演示说明和协议，更新客户端安全说明，明确 DOM 数据和字体混淆边界。
- 增加资源/源站策略回归测试与客户端/注入脚本编译检查。
- 修复字体池烘焙失败时的二次异常及退出码，增加 Docker 构建上下文排除。

兼容变更：已有网关注入 x-rbi-origin 时必须配置 RBI_ALLOWED_ORIGINS；frame 不是纯像素隔离。历史性能和视觉数字未在本轮复验。

# v0.8.3 — site-owned fonts get PUA twins (artistic/brand fonts preserved)

Any @font-face the protected site itself ships (artistic display fonts,
brand fonts) is now detected from the page CSS, fetched server-side, and
rebuilt with the session's PUA twin codepoints appended to its own cmap
(tools/build_obf_twins.py). The twin face is registered under the site's
family name with unicode-range U+F0000-10FFFF, so encoded text styled with
an artistic webfont renders from THAT font - glyph-identical to native -
while the DOM stays scrambled. Verified on the bundled demo origin with
ZCOOL KuaiLe: the hand-drawn art title renders correctly in the mirror
with all 9 title chars PUA-encoded. Build failures degrade gracefully
(text falls to the next stack family, never tofu). Up to 6 site fonts per
session, LRU-cached per (url, seed).

# v0.8.2 — obfuscation font base switched to MiSans (TrueType)

Baked the seed pool from MiSans (free-commercial, TrueType, hinted) instead
of Noto Sans SC (CFF, unhinted): on Windows clients where native rendering
resolves to local Microsoft YaHei, the CJK glyph difference vs native drops
from "perceptible" to "side-by-side scrutiny only" (digits/latin already
pixel-identical via unicode-range; line metrics unchanged). Pool size per
weight also halves (~3.3MB woff2 vs ~7.9MB). The bake pipeline is
base-font agnostic: tools/build_obf_font.py + tools/bake_pool.py accept any
subsettable TTF/OTF; per-platform pools (e.g. HarmonyOS Sans for mac-leaning
user bases) can be baked the same way.

# v0.8.1 — universal font handling: unicode-range-scoped obfuscation faces

The obfuscation @font-face rules are now scoped with
`unicode-range: U+F0000-10FFFF`: the obfuscated font only renders the
scrambled (PUA) codepoints; every other character - latin, digits,
punctuation, unencoded CJK - falls through to the visitor's LOCAL fonts,
pixel-identical to native (previously the faces shadowed whole family
names, forcing a Noto-based webfont everywhere and visibly changing
typography on machines where e.g. Microsoft YaHei resolves natively).

Font families are now extracted dynamically from the page's own CSS
(font-family declarations, generic keywords skipped, fallback list
included) instead of a hardcoded 5-name list - any site's font stack is
covered. Verified on a real external Windows Chromium, same view/state:
latin/digit regions 0.0-0.4% pixel diff vs native, no line-height shift,
CJK glyph difference reduced to designer-level (open-font ceiling).

# v0.8.0 — remove jpeg/webp/h264 pixel-stream channels

The engine is now dom + frame only:
- dom (default): real-text DOM mirror with client-native rendering and
  event-driven patches; anti-scrape via the font-obfuscation encode layer
- frame: compositor-frame-diffed PNG band fallback (no video codec)

Removed: CDP screencast jpeg/webp direct streaming, the h264 pipeline
(ffmpeg image2pipe -> libx264 -> Annex-B over WS -> client WebCodecs), the
client-side H.264 decoder and jpeg/webp frame blitter, quality selector,
ffmpeg from both Dockerfiles and CI pre-download, get-ffmpeg.sh.

# v0.7.3 — fix: repo Dockerfile is self-contained (CI docker job green again)

The previous pushes overwrote the repo Dockerfile with the production one,
which COPYs the production-only ck/ directory - the CI docker build failed on
every commit since v0.6.0 while in-production builds (where ck/ exists) kept
passing. The repo Dockerfile now: omits ck/, expects bin/ffmpeg to be fetched
by get-ffmpeg.sh (CI already does), and documents that the obfuscation font
pool (assets/obf) is baked locally via tools/ - absent pool degrades to
OBFUSCATE off automatically.

# v0.7.2 — fix: lazy-loaded stylesheets never reached the mirror (all entrance animations dead)

Root cause chain (found on a real external browser, invisible to in-container
acceptance): the app loads its second stylesheet (17 of 30 keyframes: view/
message entrance animations) into <head> seconds after login; the login POST
is a real navigation so the +600/+1500ms re-snapshots all run before the
injection, the MutationObserver's noPath:HEAD full-trigger gets swallowed by
the in-flight-snapshot guard (consumed, never requeued), and the els-drift
radar was dead code (async elCount race -> sstats.els always 0). Result: the
mirror's css froze at the login-page state forever - every entrance/ambient
animation gone while static layout kept working.

Fixes:
- css-set fingerprint fallback: 1Hz stylesheet manifest comparison in the
  stats tick; any change triggers a full resync (retries until a snapshot
  confirms the new set; independent of observer/navigation races)
- swallowed-trigger requeue: full-patch triggers arriving during an in-flight
  snapshot now set pendingFull and are re-scheduled after it completes
- observer mounts BEFORE the snapshot (kills the no-observer window across
  secondary navigations); helpers injection gets a timeout
- sstats.els async race fixed (client els-drift resync radar revived)

Verified on a real external Chromium through the production ingress: fresh
login now delivers 30/30 keyframes (264KB css), computed-style census shows
sr-fade-in/sr-view-in/sr-spin running in the mirror, and a 4-frame
burst during view switch measures 6.6%/7.3%/3.5% pixel change (was 0.000%).

# v0.7.1 — fix: obfuscation fonts must register at document level

@font-face declared inside the mirror shadow root is not applied by some
Chromium builds (reproduced on Windows): the font stack falls through to a
LOCAL font (e.g. Microsoft YaHei), plane-15 PUA codepoints have no glyph
there, and the whole page renders tofu. Container-internal Chrome happens
to honor shadow-scoped @font-face, which is why in-container acceptance
passed while real browsers showed boxes.

Fix: the client additionally injects the same @font-face rules into the
document head (standard, engine-independent); document-level faces are
visible to shadow content. Verified end-to-end through the production
ingress path on a real external Windows Chromium: login + report pages
render native-quality Chinese while the DOM remains PUA-encoded.

# v0.7.0 — 真文本 DOM 镜像 + 防抓取字体混淆（编码-解码范式）

## v4 真文本镜像（dom 模式重写）
- 镜像 DOM 携带真实文本，客户端以源站同款 CSS 原生渲染：布局/CSS 动画/悬停/图标/输入全部原生，零文本截图
- 快照开销与页面复杂度解耦（此前 4000 元素页瓦片级联 3s 的根因消除）；canvas 仍按需位图化
- 结构补丁：60ms 合并 + 祖先后代去重 + 逐批去重；全量重同步 700ms 防抖
- 同引擎对比（同 Chrome/视口/DPR）：登录页 0.145%、报表 6.3%、烽火台 3.3%、对话输入 1.34%（差异均为数据漂移/动画相位/抗锯齿）

## 防抓取字体混淆（服务端编码 → 客户端解码）
- 会话种子置换：CJK 域码点 -> PUA-A(0xF0000+) 双映射字体（原码点保留，输入框明文/域外字符照常渲染）
- CFF 轮廓原样保留（fontTools，format12 cmap 重建）——渲染与原生逐位一致
- 构建期种子池（tools/build_obf_font.py + tools/bake_pool.py），会话轮换，URL 绑定会话 id；OBFUSCATE=0 可关
- DOM/复制/爬虫视角：全部乱码（实测登录页 79 PUA / 0 可读 CJK）

## v0.6.0 — v3 元素锚定解码引擎（纯客户端 DOM 渲染）

**dom 模式彻底移除帧流**：快照 + 补丁是唯一更新通道，页面静止时零消息零流量，不存在任何帧率概念。

- 瓦片元素锚定：文字/输入框/下拉框像素以内联 background-image 锚进镜像文档流——随布局/滚动/悬停原生联动，无坐标同步、无叠加画布、无穿孔
- 结构补丁：MutationObserver → 60ms 合并窗（outer 优先去重）→ 联合矩形 clip 截图 → 子树 tileize → inner/outer 下发（零明文）
- 逐字节相同补丁跳过；轮询自更新类应用 CPU 从 ~50% 降至 ~9%（应用自身开销量级）
- 滚动：客户端本地原生滚动 + 事件上报；服务端跟随并打回声抑制标记（无回拽抖动）
- canvas 元素按需捕获：rAF 活动门 + 指数退避（450ms→3.6s），静止画布零流量
- 全量快照 700ms 防抖：根治 SPA 登录/路由切换的重同步风暴（实测 4 秒 6 次全量快照互相吞点击）
- 零明文收口：HTML 注释、aria-*、option value、根表单控件属性、明文 snapshot() 死代码全部剥除
- 路径编号与净化树对齐：script/noscript/template/注释节点在 live 与镜像两侧一致跳过
- 帧差分通道仅保留给显式 frame（像素直出）模式；frame→dom 切换彻底杀死差分循环
- 进程级 unhandledRejection 兜底，单会话故障不再击穿网关

# Changelog

本文件记录 dom-mirror 的版本演进。协议破坏性变更见 docs/PROTOCOL.md。

## v0.4.1（2026-10-23）

### Added — 网关(生产)模式的干净呈现
- `x-rbi-origin` 会话（WAF转交）自动进入生产呈现：访客只看到业务页面本身，
  演示壳（模式切换/指标面板/攻击者自测/提示条）全部隐藏，镜像铺满窗口。
- 视口自适应：客户端上报 DPR+视口尺寸，服务端按访客视口重新模拟渲染并全量重发瓦片；
  拉窗口/缩放/跨屏都跟随（构造性一致保持：瓦片始终按访客设备像素 1:1 落位）。
- `hello` 消息扩展 `w/h` 字段。

## v0.3.2（2026-10-22）

### Security / Robustness（第二轮代码审查：自查 + 独立复审）
- **资源代理白名单**：`/m/*` 只放行表现层静态资源扩展名 + 响应类型过滤，HTML/JSON/接口
  一律 403——此前 `GET /m/` 可直接拉到源站整页明文（含页面内密钥）。
- **畸形 URL 容错**：`decodeURIComponent`/`URL` 解析失败返回 400，不再打崩进程。
- **会话清理顶置**：`close`/`error` 监听先于一切 await 注册，setup 期（最长 ~23s）断连
  也释放会话槽/page/定时器——此前 3 次断连即耗尽 MAX_SESSIONS，且未监听的 error 事件
  会打崩整个进程。
- **明文快照通道彻底移除**：交互失败回退在所有模式下都不再发送 `snapshot()`。
- **客户端瓦片补丁崩溃修复**：补丁分支变量名错误（`tile` 未定义）导致每个补丁抛错并
  触发全量重同步，配合时钟形成 1Hz 重同步风暴。
- **变更不丢失且无风暴**：位图化期间的页面变更入队（有界 200 条），快照完成后走常规
  补丁链补发（此前版本直接丢弃；中间版本的"尾随全量重同步"方案会自我延续成风暴，已替换）。
- **重入保护**：`startDomMirror` 单飞（in-flight 去重），并发快照不再互相污染底板。
- ffmpeg spawn 失败降级不再打崩进程；命令串行派发；补丁截图前等 `document.fonts.ready`；
  补丁 clip 原点吸附设备像素网格；TEXTAREA 走输入瓦片路径；DOM 替换改用 `replaceWith`；
  dom 模式忽略 quality 指令；会话中 DPR 变化热更新（重新按新 DPR 渲染）；
  客户端补丁先清旧瓦片矩形（布局位移不再留影）。

## v0.3.1（2026-10-22）

### Fixed（代码审查产出）
- **live 页 select 永久破坏**：快照时把真实页面的下拉框透明化并清空选项且不恢复，
  第二次快照起底板里下拉框标签消失。现在 live 页只做等大占位，透明化只发生在克隆。
- **属性级明文泄漏**：克隆未清理 `input value` 默认值（服务端预填表单即业务数据）、
  `input[type=hidden]`（CSRF/ID）、`img alt`/`title`。瓦片模式下视觉已由像素承载，
  这些属性全部剥除。
- **无瓦片 select 的选项文本泄漏**：兜底剥除不再跳过 SELECT 子树。
- **补丁分支引用未定义变量**：`__xyPatch` 内 `ws.send(payload)` 落在块外（每个补丁
  ReferenceError 被吞，功能侥幸可用）。删除重复发送。
- **补丁瓦片服务端重采样**：clip 原点未吸附设备像素网格，分数坐标先被 CDP 重采样。
- **会话关闭双扣**：`sessions--` 在 close 与 catch 两路都可能执行 → 计数变负。
- **客户端画布增高清空**：canvas.height 重设会清空已画内容，增高时先拷贝回填。

## v0.3.0（2026-10-22）

### Added — DOM 通道升级为"服务端像素瓦片"架构（默认推荐）
- **100% 一致（构造性）**：所有可见文字/图表/下拉框/输入框外观 = 服务端按访客 DPR
  （`hello` 消息上报，`Emulation.setDeviceMetricsOverride` 模拟）渲染的原始像素，
  PNG 无损下发，客户端在设备分辨率 canvas 上以整数设备坐标 1:1 位块拷贝——
  访客看到的就是服务端渲染的那些像素本身，不存在"像不像"。
- **零明文（实测）**：镜像 DOM textContent 业务可见字符 = 0；WS 下行仅 PNG 瓦片。
  明文快照的所有发送路径已焊死（全量重同步/交互回退均强制走瓦片化）。
- 输入框：背景瓦片显示 placeholder/默认值像素，键入时客户端隐藏背景、键入内容本机渲染。
- 残差实测（DPR 1.25、同引擎、冻结时钟）：整页 1.34–1.46 /255，仅剩输入类交互元素
  的本机渲染与骨架描边 AA；文字区域构造性一致。
- 已知边界：select 下拉展开列表、输入框键入文字为本机渲染；IME 合成同前。

### Fixed
- 消息队列提到会话初始化最顶端：冷启动（Chrome 拉起数秒）期间到达的 hello/mode
  不再被 ws 库丢弃（此前首个会话 DPR 恒为 1、模式切换可能失效）。
- PAGE_HELPERS 模板内换行转义、文本节点量测（Range 而非 getBoundingClientRect）。

## v0.2.1（2026-10-22）

### Fixed
- **文字残差归零**：源站经 fontconfig 系统字体路径渲染，镜像走 webfont 路径，FreeType 参数
  不同导致文字区 ~1/255 残差。现在服务端 Chrome 加载源站后注入与镜像同款的 @font-face
  （/f/* 路由开放 CORS），三条渲染链（服务端/镜像/客户端 webfont）完全同源。
  实测（冻结时钟、同引擎）：整页平均差 0.707 → 0.0086，静态区 1.20 → 0.019，
  表格文字区 1.00 → **0（逐位相同）**。访客端剩余差异仅为其操作系统文字栈
  （如 Windows DirectWrite 的 gamma/contrast）——无任何网页 API 可控，见 README 安全边界。

## v0.2.0（2026-10-22）

### Removed（破坏性）
- 移除 `dombitmap`（DOM+文字位图）与 `skiadom`（DOM+引擎文字）两个实验通道，产品聚焦 DOM 镜像；
  像素通道（jpeg/webp/h264）保留作保真基准与重交互页面兜底。完整实现见 git 历史 v0.1.x。
- 移除 CanvasKit 引擎下发（`/ck/*`、`get-canvaskit.sh`）与引擎字体路由（`/f/noto`、`/f/noto-bold-otf`）；
  npm 包从 35.5MB 减至 ~16MB（保留 DOM 模式所需的 Regular/Bold WOFF2）。

### 升级
- `DEFAULT_MODE` 与 WS `mode` 取值不再接受 `dombitmap` / `skiadom`，传旧值会回退 `jpeg`。

## v0.1.1（2026-10-22）

### Fixed
- **镜像整体布局偏移**：canvas→img 兜底未保留原盒子的 display/尺寸，源站 `canvas{display:block}`
  等选择器在镜像中匹配不到 img，inline 空隙使图表以下内容整体偏移（实测 +5px，skiadom 文字与
  骨架错位）。现在内联保留 display/width/height——逐元素实测 dom/skiadom 全部 Δ=0，
  对无损真基准像素差 0.70/0.75（avg per 255）。
- **button/inline-block 内文字的占位高度**：Chrome 对其 range rect 返回字体盒而非行盒，
  占位直接采用会使行盒塌陷（按钮 38→34px）。现改用父元素内容盒高度。
- skiadom：下拉框（select）在镜像中显示为空——option 文本被占位/清空导致原生控件标签消失。
  现在 SELECT 子树不参与 runs 收集，克隆时仅保留选中项标签（其余 option 文本不下发）。
- 三个 runs 收集器跳过 SCRIPT/STYLE 等标签时未计数，导致后续兄弟节点路径错位
  （dombitmap 下可能造成个别文本替换静默失败）。

### 性能
- 静态资源按 Accept-Encoding 协商 gzip 并按文件缓存（canvaskit.wasm 7→3.3MB）+
  Cache-Control immutable + 客户端在 WS 建立时后台预取引擎资源（切换 skiadom 即秒开）。
- 字体下发从 fontconfig TTC（21MB×2，含全部 CJK 语言字形）改为 SC 单面提取 + 与 Regular
  同覆盖子集（30,890 字位）+ WOFF2（Regular 6.1MB / Bold 10.2MB）；引擎通道保留 OTF（gzip 传输）。

### 工程
- package.json 公开化：scoped 包名 `@lizhen-xxaq/dom-mirror`（npm 上 `dom-mirror` 已被占用），
  files 清单补 `get-canvaskit.sh`，`npm run setup` 一键取回 ffmpeg/CanvasKit。

## v0.1.0（2026-10-22）

首个发布版本：RBI 引擎 + 五通道演示，Apache-2.0。

### 通道
- `jpeg` / `webp`：CDP screencast 直发（30fps 节流、仅变化推帧、q10-95 运行时可切）
- `h264`：screencast → ffmpeg(x264 ultrafast/zerolatency) → Annex-B over WS → WebCodecs 解码
  （关键参数 `-analyzeduration 0 -probesize 1M`：稀疏输入首帧即出流）
- `dom`：DOM 镜像——海关序列化（剥 script/事件属性、URL 重写、canvas→位图）、元素级补丁、
  路径回传事件、字体一致性（服务端 fontconfig TTC 下发，FontFace API 按字重注册）
- `dombitmap`：DOM+文字位图——文本替换为服务端渲染裁切（inline 放置 + 实测 relative 归位，
  布局零扰动），不可见文本剥除；镜像零明文

### 实测（1280×800，内网）
- 交互延迟：dom/dombitmap 4–8ms；jpeg 27–30ms；h264 30–33ms
- 交互流量：dombitmap 位图补丁 KB 级；dom ~1.4KB/次；h264 456KB；jpeg 2050KB（同场景）
- 一致性：dombitmap 服务端自渲染 vs 无损真基准 avg 3.16/255，文本区 0.0

### 工程设施
- WS 协议 v0.1 文档化（docs/PROTOCOL.md），依赖包化契约
- GitHub Actions CI：语法/结构/协议检查 + Docker 构建 + 冒烟探活
- Docker 一键运行，内置演示源站；支持 `ORIGIN_URL` 指向任意真实站点

### 已知边界
见 README"已知边界"清单（表格行 1-2px 偏移、虚拟滚动页面建议像素通道、IME/深链接待做等）。

### 路线
- v0.2：npm 依赖包形态 + Go（chromedp）实现
- v0.3：浏览器池/会话管理与产品化接入
