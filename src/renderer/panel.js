'use strict';

/*
 * Right side panel: a small browser with tabs.
 *
 * Each conversation owns its own set of tabs — the outputs list, the diff, any
 * file opened in the panel, any web page — and the panel itself is independent
 * of the left sidebar. Folding either column keeps the tabs; closing the panel
 * keeps them too, but puts their renderers to sleep (a "tombstone"): the tab
 * keeps its path or URL and scroll position, the canvas or <webview> is thrown
 * away, and switching back rebuilds it. Without that, every page ever opened
 * would keep a renderer process alive and the app would crawl after a while.
 *
 * The panel is also the preview host: PDFs are drawn by features/pdf-view.js,
 * slides by features/slide-view.js. A box annotation drawn in the full-window
 * preview names the page/slide it belongs to (shared/preview-annotation.js).
 */
(function () {
  const tr = window.I18N.t;
  const { $, h, esc, icon, relativeTime, basename, diffStats, renderDiff, splitDiffByFile, toast } = window.UI;
  const api = window.agent;

  // At most two web pages and two file previews stay live across all
  // conversations; everything older is tombstoned. Tabs themselves are cheap,
  // but a conversation that keeps opening files should not grow without bound.
  const LIMITS = { webviews: 2, fileViews: 2, tabsPerThread: 12, tabsTotal: 30 };
  const OPEN_KEY = 'cocode.panelOpen';
  const RECENT_KEY = 'cocode.browserRecent';
  const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  // The address field doubles as a search box: a valid address opens as-is,
  // anything else (including an empty field) becomes a Bing search request.
  const SEARCH_URL = 'https://www.bing.com/search?q=';
  // Apple's continuous corner: a 45-degree circular arc with a 22.5-degree
  // curvature transition on each side (smoothstep3), normalized per axis.

  const PHONE_OUTER_PATH =
    'M0.7847 0.0000 L0.7885 0.0000 L0.7923 0.0000 L0.7961 0.0000 L0.7999 0.0000 L0.8037 0.0000 L0.8075 0.0000 L0.8113 0.0000 L0.8151 0.0000 L0.8189 0.0000 L0.8227 0.0001 L0.8265 0.0001 L0.8303 0.0001 L0.8341 0.0002 L0.8379 0.0003 L0.8417 0.0003 L0.8455 0.0004 L0.8492 0.0006 L0.8530 0.0007 L0.8568 0.0009 L0.8606 0.0011 L0.8643 0.0014 L0.8681 0.0017 L0.8718 0.0020 L0.8756 0.0023 L0.8793 0.0027 L0.8829 0.0031 L0.8866 0.0036 L0.8902 0.0041 L0.8938 0.0047 L0.8974 0.0053 L0.9010 0.0059 L0.9045 0.0066 L0.90' +
    '80 0.0073 L0.9114 0.0080 L0.9148 0.0088 L0.9181 0.0097 L0.9214 0.0105 L0.9247 0.0114 L0.9279 0.0124 L0.9311 0.0133 L0.9342 0.0144 L0.9372 0.0154 L0.9402 0.0165 L0.9432 0.0176 L0.9460 0.0188 L0.9489 0.0199 L0.9516 0.0211 L0.9543 0.0224 L0.9569 0.0237 L0.9595 0.0250 L0.9619 0.0263 L0.9644 0.0277 L0.9667 0.0290 L0.9690 0.0305 L0.9711 0.0319 L0.9733 0.0334 L0.9753 0.0348 L0.9772 0.0363 L0.9791 0.0379 L0.9809 0.0394 L0.9826 0.0410 L0.9842 0.0426 L0.9858 0.0442 L0.9872 0.0458 L0.9886 0.0475 L0.9899 0.' +
    '0491 L0.9911 0.0508 L0.9922 0.0525 L0.9932 0.0542 L0.9941 0.0559 L0.9950 0.0576 L0.9957 0.0593 L0.9964 0.0610 L0.9970 0.0628 L0.9976 0.0645 L0.9980 0.0663 L0.9984 0.0680 L0.9987 0.0698 L0.9990 0.0715 L0.9993 0.0733 L0.9995 0.0750 L0.9996 0.0768 L0.9997 0.0785 L0.9998 0.0803 L0.9999 0.0820 L0.9999 0.0838 L1.0000 0.0856 L1.0000 0.0873 L1.0000 0.0891 L1.0000 0.0908 L1.0000 0.0926 L1.0000 0.0944 L1.0000 0.0961 L1.0000 0.0979 L1.0000 0.0996 L1.0000 0.1014 L1.0000 0.8986 L1.0000 0.9004 L1.0000 0.9022 ' +
    'L1.0000 0.9040 L1.0000 0.9058 L1.0000 0.9076 L1.0000 0.9093 L1.0000 0.9111 L1.0000 0.9129 L0.9999 0.9147 L0.9999 0.9165 L0.9998 0.9183 L0.9997 0.9201 L0.9996 0.9219 L0.9995 0.9237 L0.9993 0.9254 L0.9990 0.9272 L0.9988 0.9290 L0.9984 0.9308 L0.9980 0.9326 L0.9976 0.9344 L0.9971 0.9361 L0.9965 0.9379 L0.9958 0.9397 L0.9951 0.9414 L0.9942 0.9431 L0.9933 0.9449 L0.9923 0.9466 L0.9912 0.9483 L0.9901 0.9500 L0.9888 0.9517 L0.9875 0.9534 L0.9860 0.9550 L0.9845 0.9567 L0.9829 0.9583 L0.9812 0.9599 L0.97' +
    '95 0.9615 L0.9776 0.9630 L0.9757 0.9645 L0.9737 0.9661 L0.9716 0.9675 L0.9695 0.9690 L0.9673 0.9704 L0.9650 0.9719 L0.9626 0.9732 L0.9602 0.9746 L0.9577 0.9759 L0.9551 0.9772 L0.9524 0.9785 L0.9497 0.9797 L0.9470 0.9809 L0.9441 0.9821 L0.9413 0.9832 L0.9383 0.9843 L0.9353 0.9854 L0.9323 0.9864 L0.9292 0.9874 L0.9260 0.9884 L0.9228 0.9893 L0.9196 0.9902 L0.9163 0.9910 L0.9129 0.9918 L0.9096 0.9926 L0.9061 0.9933 L0.9027 0.9940 L0.8992 0.9946 L0.8957 0.9952 L0.8921 0.9958 L0.8886 0.9963 L0.8850 0.' +
    '9968 L0.8814 0.9972 L0.8777 0.9976 L0.8741 0.9980 L0.8704 0.9983 L0.8667 0.9986 L0.8630 0.9988 L0.8593 0.9991 L0.8556 0.9993 L0.8519 0.9994 L0.8481 0.9995 L0.8444 0.9997 L0.8407 0.9997 L0.8369 0.9998 L0.8332 0.9999 L0.8295 0.9999 L0.8257 0.9999 L0.8220 1.0000 L0.8183 1.0000 L0.8145 1.0000 L0.8108 1.0000 L0.8071 1.0000 L0.8033 1.0000 L0.7996 1.0000 L0.7959 1.0000 L0.7921 1.0000 L0.7884 1.0000 L0.7847 1.0000 L0.2153 1.0000 L0.2115 1.0000 L0.2077 1.0000 L0.2039 1.0000 L0.2001 1.0000 L0.1963 1.0000 ' +
    'L0.1925 1.0000 L0.1887 1.0000 L0.1849 1.0000 L0.1811 1.0000 L0.1773 0.9999 L0.1735 0.9999 L0.1697 0.9999 L0.1659 0.9998 L0.1621 0.9997 L0.1583 0.9997 L0.1545 0.9996 L0.1508 0.9994 L0.1470 0.9993 L0.1432 0.9991 L0.1394 0.9989 L0.1357 0.9986 L0.1319 0.9983 L0.1282 0.9980 L0.1244 0.9977 L0.1207 0.9973 L0.1171 0.9969 L0.1134 0.9964 L0.1098 0.9959 L0.1062 0.9953 L0.1026 0.9947 L0.0990 0.9941 L0.0955 0.9934 L0.0920 0.9927 L0.0886 0.9920 L0.0852 0.9912 L0.0819 0.9903 L0.0786 0.9895 L0.0753 0.9886 L0.07' +
    '21 0.9876 L0.0689 0.9867 L0.0658 0.9856 L0.0628 0.9846 L0.0598 0.9835 L0.0568 0.9824 L0.0540 0.9812 L0.0511 0.9801 L0.0484 0.9789 L0.0457 0.9776 L0.0431 0.9763 L0.0405 0.9750 L0.0381 0.9737 L0.0356 0.9723 L0.0333 0.9710 L0.0310 0.9695 L0.0289 0.9681 L0.0267 0.9666 L0.0247 0.9652 L0.0228 0.9637 L0.0209 0.9621 L0.0191 0.9606 L0.0174 0.9590 L0.0158 0.9574 L0.0142 0.9558 L0.0128 0.9542 L0.0114 0.9525 L0.0101 0.9509 L0.0089 0.9492 L0.0078 0.9475 L0.0068 0.9458 L0.0059 0.9441 L0.0050 0.9424 L0.0043 0.' +
    '9407 L0.0036 0.9390 L0.0030 0.9372 L0.0024 0.9355 L0.0020 0.9337 L0.0016 0.9320 L0.0013 0.9302 L0.0010 0.9285 L0.0007 0.9267 L0.0005 0.9250 L0.0004 0.9232 L0.0003 0.9215 L0.0002 0.9197 L0.0001 0.9180 L0.0001 0.9162 L0.0000 0.9144 L0.0000 0.9127 L0.0000 0.9109 L0.0000 0.9092 L0.0000 0.9074 L0.0000 0.9056 L0.0000 0.9039 L0.0000 0.9021 L0.0000 0.9004 L0.0000 0.8986 L0.0000 0.1014 L0.0000 0.0996 L0.0000 0.0978 L0.0000 0.0960 L0.0000 0.0942 L0.0000 0.0924 L0.0000 0.0907 L0.0000 0.0889 L0.0000 0.0871 ' +
    'L0.0001 0.0853 L0.0001 0.0835 L0.0002 0.0817 L0.0003 0.0799 L0.0004 0.0781 L0.0005 0.0763 L0.0007 0.0746 L0.0010 0.0728 L0.0012 0.0710 L0.0016 0.0692 L0.0020 0.0674 L0.0024 0.0656 L0.0029 0.0639 L0.0035 0.0621 L0.0042 0.0603 L0.0049 0.0586 L0.0058 0.0569 L0.0067 0.0551 L0.0077 0.0534 L0.0088 0.0517 L0.0099 0.0500 L0.0112 0.0483 L0.0125 0.0466 L0.0140 0.0450 L0.0155 0.0433 L0.0171 0.0417 L0.0188 0.0401 L0.0205 0.0385 L0.0224 0.0370 L0.0243 0.0355 L0.0263 0.0339 L0.0284 0.0325 L0.0305 0.0310 L0.03' +
    '27 0.0296 L0.0350 0.0281 L0.0374 0.0268 L0.0398 0.0254 L0.0423 0.0241 L0.0449 0.0228 L0.0476 0.0215 L0.0503 0.0203 L0.0530 0.0191 L0.0559 0.0179 L0.0587 0.0168 L0.0617 0.0157 L0.0647 0.0146 L0.0677 0.0136 L0.0708 0.0126 L0.0740 0.0116 L0.0772 0.0107 L0.0804 0.0098 L0.0837 0.0090 L0.0871 0.0082 L0.0904 0.0074 L0.0939 0.0067 L0.0973 0.0060 L0.1008 0.0054 L0.1043 0.0048 L0.1079 0.0042 L0.1114 0.0037 L0.1150 0.0032 L0.1186 0.0028 L0.1223 0.0024 L0.1259 0.0020 L0.1296 0.0017 L0.1333 0.0014 L0.1370 0.' +
    '0012 L0.1407 0.0009 L0.1444 0.0007 L0.1481 0.0006 L0.1519 0.0005 L0.1556 0.0003 L0.1593 0.0003 L0.1631 0.0002 L0.1668 0.0001 L0.1705 0.0001 L0.1743 0.0001 L0.1780 0.0000 L0.1817 0.0000 L0.1855 0.0000 L0.1892 0.0000 L0.1929 0.0000 L0.1967 0.0000 L0.2004 0.0000 L0.2041 0.0000 L0.2079 0.0000 L0.2116 0.0000 L0.2153 0.0000 Z';

  const PHONE_INNER_PATH =
    'M0.8021 0.0000 L0.8056 0.0000 L0.8091 0.0000 L0.8126 0.0000 L0.8161 0.0000 L0.8196 0.0000 L0.8231 0.0000 L0.8266 0.0000 L0.8301 0.0000 L0.8336 0.0000 L0.8370 0.0001 L0.8405 0.0001 L0.8440 0.0001 L0.8475 0.0002 L0.8510 0.0002 L0.8545 0.0003 L0.8580 0.0004 L0.8615 0.0005 L0.8649 0.0007 L0.8684 0.0008 L0.8719 0.0010 L0.8753 0.0012 L0.8788 0.0015 L0.8822 0.0018 L0.8856 0.0021 L0.8890 0.0024 L0.8924 0.0028 L0.8958 0.0033 L0.8991 0.0037 L0.9025 0.0042 L0.9057 0.0048 L0.9090 0.0053 L0.9122 0.0059 L0.91' +
    '54 0.0066 L0.9186 0.0073 L0.9217 0.0080 L0.9248 0.0087 L0.9278 0.0095 L0.9308 0.0103 L0.9338 0.0112 L0.9367 0.0120 L0.9395 0.0130 L0.9423 0.0139 L0.9451 0.0149 L0.9478 0.0159 L0.9504 0.0169 L0.9530 0.0180 L0.9555 0.0191 L0.9580 0.0202 L0.9604 0.0213 L0.9628 0.0225 L0.9650 0.0237 L0.9672 0.0249 L0.9694 0.0262 L0.9715 0.0275 L0.9735 0.0288 L0.9754 0.0301 L0.9773 0.0314 L0.9791 0.0328 L0.9808 0.0342 L0.9825 0.0356 L0.9840 0.0370 L0.9855 0.0384 L0.9869 0.0399 L0.9883 0.0413 L0.9895 0.0428 L0.9907 0.' +
    '0443 L0.9918 0.0458 L0.9928 0.0473 L0.9938 0.0488 L0.9946 0.0504 L0.9954 0.0519 L0.9961 0.0535 L0.9967 0.0550 L0.9973 0.0566 L0.9978 0.0582 L0.9982 0.0597 L0.9985 0.0613 L0.9988 0.0629 L0.9991 0.0645 L0.9993 0.0661 L0.9995 0.0677 L0.9996 0.0692 L0.9997 0.0708 L0.9998 0.0724 L0.9999 0.0740 L0.9999 0.0756 L1.0000 0.0772 L1.0000 0.0787 L1.0000 0.0803 L1.0000 0.0819 L1.0000 0.0835 L1.0000 0.0851 L1.0000 0.0867 L1.0000 0.0883 L1.0000 0.0898 L1.0000 0.0914 L1.0000 0.9086 L1.0000 0.9102 L1.0000 0.9118 ' +
    'L1.0000 0.9134 L1.0000 0.9150 L1.0000 0.9166 L1.0000 0.9182 L1.0000 0.9199 L1.0000 0.9215 L0.9999 0.9231 L0.9999 0.9247 L0.9998 0.9263 L0.9997 0.9279 L0.9996 0.9295 L0.9995 0.9312 L0.9993 0.9328 L0.9991 0.9344 L0.9989 0.9360 L0.9986 0.9376 L0.9982 0.9392 L0.9978 0.9408 L0.9973 0.9424 L0.9968 0.9440 L0.9962 0.9456 L0.9955 0.9472 L0.9947 0.9487 L0.9939 0.9503 L0.9929 0.9518 L0.9919 0.9534 L0.9909 0.9549 L0.9897 0.9564 L0.9885 0.9579 L0.9872 0.9594 L0.9858 0.9609 L0.9843 0.9624 L0.9828 0.9638 L0.98' +
    '11 0.9652 L0.9795 0.9666 L0.9777 0.9680 L0.9759 0.9694 L0.9739 0.9707 L0.9720 0.9721 L0.9699 0.9733 L0.9678 0.9746 L0.9656 0.9759 L0.9634 0.9771 L0.9611 0.9783 L0.9587 0.9795 L0.9563 0.9806 L0.9538 0.9817 L0.9513 0.9828 L0.9487 0.9838 L0.9460 0.9849 L0.9433 0.9859 L0.9406 0.9868 L0.9378 0.9877 L0.9349 0.9886 L0.9320 0.9895 L0.9291 0.9903 L0.9261 0.9911 L0.9231 0.9919 L0.9200 0.9926 L0.9169 0.9933 L0.9137 0.9940 L0.9106 0.9946 L0.9074 0.9952 L0.9041 0.9957 L0.9009 0.9962 L0.8976 0.9967 L0.8943 0.' +
    '9971 L0.8910 0.9975 L0.8876 0.9979 L0.8843 0.9982 L0.8809 0.9985 L0.8775 0.9987 L0.8741 0.9990 L0.8707 0.9992 L0.8673 0.9993 L0.8639 0.9995 L0.8604 0.9996 L0.8570 0.9997 L0.8536 0.9998 L0.8502 0.9998 L0.8467 0.9999 L0.8433 0.9999 L0.8399 0.9999 L0.8364 1.0000 L0.8330 1.0000 L0.8296 1.0000 L0.8261 1.0000 L0.8227 1.0000 L0.8193 1.0000 L0.8159 1.0000 L0.8124 1.0000 L0.8090 1.0000 L0.8056 1.0000 L0.8021 1.0000 L0.1979 1.0000 L0.1944 1.0000 L0.1909 1.0000 L0.1874 1.0000 L0.1839 1.0000 L0.1804 1.0000 ' +
    'L0.1769 1.0000 L0.1734 1.0000 L0.1699 1.0000 L0.1664 1.0000 L0.1630 0.9999 L0.1595 0.9999 L0.1560 0.9999 L0.1525 0.9998 L0.1490 0.9998 L0.1455 0.9997 L0.1420 0.9996 L0.1385 0.9995 L0.1351 0.9993 L0.1316 0.9992 L0.1281 0.9990 L0.1247 0.9988 L0.1212 0.9985 L0.1178 0.9982 L0.1144 0.9979 L0.1110 0.9976 L0.1076 0.9972 L0.1042 0.9967 L0.1009 0.9963 L0.0975 0.9958 L0.0943 0.9952 L0.0910 0.9947 L0.0878 0.9941 L0.0846 0.9934 L0.0814 0.9927 L0.0783 0.9920 L0.0752 0.9913 L0.0722 0.9905 L0.0692 0.9897 L0.06' +
    '62 0.9888 L0.0633 0.9880 L0.0605 0.9870 L0.0577 0.9861 L0.0549 0.9851 L0.0522 0.9841 L0.0496 0.9831 L0.0470 0.9820 L0.0445 0.9809 L0.0420 0.9798 L0.0396 0.9787 L0.0372 0.9775 L0.0350 0.9763 L0.0328 0.9751 L0.0306 0.9738 L0.0285 0.9725 L0.0265 0.9712 L0.0246 0.9699 L0.0227 0.9686 L0.0209 0.9672 L0.0192 0.9658 L0.0175 0.9644 L0.0160 0.9630 L0.0145 0.9616 L0.0131 0.9601 L0.0117 0.9587 L0.0105 0.9572 L0.0093 0.9557 L0.0082 0.9542 L0.0072 0.9527 L0.0062 0.9512 L0.0054 0.9496 L0.0046 0.9481 L0.0039 0.' +
    '9465 L0.0033 0.9450 L0.0027 0.9434 L0.0022 0.9418 L0.0018 0.9403 L0.0015 0.9387 L0.0012 0.9371 L0.0009 0.9355 L0.0007 0.9339 L0.0005 0.9323 L0.0004 0.9308 L0.0003 0.9292 L0.0002 0.9276 L0.0001 0.9260 L0.0001 0.9244 L0.0000 0.9228 L0.0000 0.9213 L0.0000 0.9197 L0.0000 0.9181 L0.0000 0.9165 L0.0000 0.9149 L0.0000 0.9133 L0.0000 0.9117 L0.0000 0.9102 L0.0000 0.9086 L0.0000 0.0914 L0.0000 0.0898 L0.0000 0.0882 L0.0000 0.0866 L0.0000 0.0850 L0.0000 0.0834 L0.0000 0.0818 L0.0000 0.0801 L0.0000 0.0785 ' +
    'L0.0001 0.0769 L0.0001 0.0753 L0.0002 0.0737 L0.0003 0.0721 L0.0004 0.0705 L0.0005 0.0688 L0.0007 0.0672 L0.0009 0.0656 L0.0011 0.0640 L0.0014 0.0624 L0.0018 0.0608 L0.0022 0.0592 L0.0027 0.0576 L0.0032 0.0560 L0.0038 0.0544 L0.0045 0.0528 L0.0053 0.0513 L0.0061 0.0497 L0.0071 0.0482 L0.0081 0.0466 L0.0091 0.0451 L0.0103 0.0436 L0.0115 0.0421 L0.0128 0.0406 L0.0142 0.0391 L0.0157 0.0376 L0.0172 0.0362 L0.0189 0.0348 L0.0205 0.0334 L0.0223 0.0320 L0.0241 0.0306 L0.0261 0.0293 L0.0280 0.0279 L0.03' +
    '01 0.0267 L0.0322 0.0254 L0.0344 0.0241 L0.0366 0.0229 L0.0389 0.0217 L0.0413 0.0205 L0.0437 0.0194 L0.0462 0.0183 L0.0487 0.0172 L0.0513 0.0162 L0.0540 0.0151 L0.0567 0.0141 L0.0594 0.0132 L0.0622 0.0123 L0.0651 0.0114 L0.0680 0.0105 L0.0709 0.0097 L0.0739 0.0089 L0.0769 0.0081 L0.0800 0.0074 L0.0831 0.0067 L0.0863 0.0060 L0.0894 0.0054 L0.0926 0.0048 L0.0959 0.0043 L0.0991 0.0038 L0.1024 0.0033 L0.1057 0.0029 L0.1090 0.0025 L0.1124 0.0021 L0.1157 0.0018 L0.1191 0.0015 L0.1225 0.0013 L0.1259 0.' +
    '0010 L0.1293 0.0008 L0.1327 0.0007 L0.1361 0.0005 L0.1396 0.0004 L0.1430 0.0003 L0.1464 0.0002 L0.1498 0.0002 L0.1533 0.0001 L0.1567 0.0001 L0.1601 0.0001 L0.1636 0.0000 L0.1670 0.0000 L0.1704 0.0000 L0.1739 0.0000 L0.1773 0.0000 L0.1807 0.0000 L0.1841 0.0000 L0.1876 0.0000 L0.1910 0.0000 L0.1944 0.0000 L0.1979 0.0000 Z';
  let seq = 0;
  let tabDrag;
  let stripOwner;
  const parkedTextDrafts = new Map();
  const reduceMotion = () => window.UI.motionReduced?.() ?? window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const state = {
    view: null,
    threadId: null,
    threads: new Map(), // key -> { tabs, active }
    wantOpen: false
  };

  const panel = () => $('diff-panel');
  const body = () => $('diff-panel-body');
  const isOpen = () => Boolean(panel() && !panel().hidden);
  let draftKey = Symbol('draft');
  const keyNow = () => state.threadId || draftKey;

  const FILE_ICONS = [
    [/\.(md|markdown)$/i, 'file', tr('文档')],
    [/\.(docx?|txt|rtf|wps)$/i, 'fileText', tr('文档')],
    [/\.(xlsx?|csv|tsv|et)$/i, 'table', tr('表格')],
    [/\.(pptx?|key|dps)$/i, 'slides', tr('演示')],
    [/\.pdf$/i, 'book', 'PDF'],
    [/\.(png|jpe?g|gif|webp|bmp)$/i, 'image', tr('图片')],
    [/\.(js|cjs|mjs|ts|tsx|jsx|py|java|c|cpp|h|go|rs|rb|php|sh|sql|css|html?|svg)$/i, 'code', tr('代码')]
  ];
  const fileKind = (p) => (FILE_ICONS.find(([re]) => re.test(p)) || [null, 'file', tr('文件')]).slice(1);
  const folderOf = (rel) => String(rel).split(/[\\/]/).slice(0, -1).join('/');

  function formatSize(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // ---- Tabs -----------------------------------------------------------------

  function threadState(key = keyNow()) {
    let ts = state.threads.get(key);
    if (!ts) {
      ts = { tabs: [], active: null };
      state.threads.set(key, ts);
      const outputs = makeTab(ts, { kind: 'outputs', title: tr('成果'), pinned: true });
      ts.active = outputs.id;
    }
    return ts;
  }

  function makeTab(ts, spec) {
    const tab = {
      id: `tab_${Date.now()}_${(seq += 1)}`,
      kind: spec.kind,
      title: spec.title || '',
      path: spec.path || '',
      url: spec.url || '',
      turn: spec.turn || null,
      pinned: Boolean(spec.pinned),
      scroll: 0,
      innerScroll: 0,
      live: null,
      pane: null,
      annotMode: false,
      sleeping: false,
      lastActive: Date.now(),
      // An AI-controlled tab: it is never tombstoned, so the agent keeps
      // driving the same <webview> while the panel is folded or the user reads
      // another conversation. The strip marks it.
      agent: Boolean(spec.agent),
      keepAlive: Boolean(spec.agent),
      threadId: spec.threadId || '',
      sideChatId: spec.sideChatId || ''
    };
    ts.tabs.push(tab);
    return tab;
  }

  function ensureTab(ts, kind) {
    let tab = ts.tabs.find((t) => t.kind === kind);
    if (!tab) tab = makeTab(ts, { kind, title: kind === 'diff' ? tr('改动') : tr('成果'), pinned: kind === 'outputs' });
    return tab;
  }

  function activeTab() {
    const ts = threadState();
    return ts.tabs.find((t) => t.id === ts.active) || ts.tabs[0] || null;
  }

  function findTab(ts, kind, key) {
    return ts.tabs.find((t) => t.kind === kind && (kind === 'file' ? t.path === key : t.url === key)) || null;
  }

  function openFileTab(path) {
    const ts = threadState();
    let tab = findTab(ts, 'file', path);
    if (!tab) {
      tab = makeTab(ts, { kind: 'file', title: basename(path), path });
      if (parkedTextDrafts.has(path)) {
        tab.textDraft = parkedTextDrafts.get(path);
        parkedTextDrafts.delete(path);
      }
      // Reuse the space: the oldest inactive tab makes way for a new document.
      while (ts.tabs.length > LIMITS.tabsPerThread) {
        const victim = ts.tabs.filter((t) => !t.pinned && !t.textDraft && !t.keepAlive && t.id !== tab.id && t.id !== ts.active)
          .sort((a, b) => a.lastActive - b.lastActive)[0];
        if (!victim) break;
        dropTab(ts, victim, { render: false });
      }
    }
    return tab;
  }

  function openUrlTab(url, forceNew = false, ts = threadState(), opts = {}) {
    const clean = browserUrl(url);
    if (clean === null) return null;
    let tab = clean && !forceNew ? findTab(ts, 'url', clean) : null;
    if (!tab) {
      tab = makeTab(ts, { kind: 'url', title: clean ? hostOf(clean) : tr('新标签页'), url: clean, ...opts });
      tab.localPreview = isLocalPreviewUrl(clean);
      while (ts.tabs.length > LIMITS.tabsPerThread) {
        const victim = ts.tabs.filter((t) => !t.pinned && !t.textDraft && !t.keepAlive && t.id !== tab.id && t.id !== ts.active)
          .sort((a, b) => a.lastActive - b.lastActive)[0];
        if (!victim) break;
        dropTab(ts, victim, { render: false });
      }
    }
    return tab;
  }

  function hostOf(url) {
    try {
      const u = new URL(url);
      if (isLocalPreviewUrl(url)) return decodeURIComponent(u.pathname.split('/').pop() || '') || tr('本地预览');
      return u.hostname.replace(/^www\./, '') || url;
    } catch (_) {
      return url;
    }
  }

  function browserUrl(raw) {
    const value = String(raw || '').trim();
    if (!value || value === 'about:blank') return '';
    try {
      const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
      return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : null;
    } catch (_) {
      return null;
    }
  }

  // A silent Schemeful URL ("example.com:8080") must stay an address, so only
  // an explicit "scheme://" counts as a complete URL here.
  function looksLikeAddress(value) {
    if (/\s/.test(value) || value.startsWith('?') || value.startsWith('#')) return false;
    // "12345" is a query, not the decimal form of an IPv4 address.
    if (/^\d+$/.test(value)) return false;
    let parsed;
    try { parsed = new URL(`https://${value}`); } catch (_) { return false; }
    const host = parsed.hostname.replace(/\.$/, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return true;
    return /\.[a-z\u00a1-\uffff]{2,24}$/i.test(host);
  }

  // Address-bar input: only a valid address opens as-is; every other input,
  // including an empty field, becomes a Bing search request.
  function resolveAddress(raw) {
    const value = String(raw || '').trim();
    if (value === 'about:blank') return '';
    if (value && (/^[a-z][a-z\d+.-]*:\/\//i.test(value) || looksLikeAddress(value))) return browserUrl(value);
    return SEARCH_URL + encodeURIComponent(value);
  }

  // Shared SVG clips: the metal shell and the screen keep concentric Apple
  // continuous corners; objectBoundingBox keeps them proportional at any size.
  function ensurePhoneClip() {
    if (document.getElementById('cocode-phone-outer')) return;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    const add = (id, d) => {
      const clip = document.createElementNS(NS, 'clipPath');
      clip.setAttribute('id', id);
      clip.setAttribute('clipPathUnits', 'objectBoundingBox');
      const shape = document.createElementNS(NS, 'path');
      shape.setAttribute('d', d);
      clip.appendChild(shape);
      svg.appendChild(clip);
    };
    add('cocode-phone-outer', PHONE_OUTER_PATH);
    add('cocode-phone-inner', PHONE_INNER_PATH);
    document.body.appendChild(svg);
  }

  function isLocalPreviewUrl(url) {
    try {
      const { protocol, hostname, port } = new URL(url);
      return protocol === 'http:' && Boolean(port) && /^[a-f0-9]{48}\.localhost$/.test(hostname);
    } catch (_) {
      return false;
    }
  }

  function activate(id, { focus = false } = {}) {
    const ts = threadState();
    const tab = ts.tabs.find((t) => t.id === id);
    if (!tab) return;
    const prev = activeTab();
    if (prev && prev.id !== tab.id) captureScroll(prev);
    ts.active = tab.id;
    tab.lastActive = Date.now();
    tab.sleeping = false;
    renderBody();
    if (window.FilePreview && tab.pane && window.FilePreview.refreshIn) window.FilePreview.refreshIn(tab.pane);
    if (tab.live && tab.live.refreshRecent && !tab.url) tab.live.refreshRecent();
    if (tab.pane && !tab.pane.classList.contains('fp-embedded-host')) tab.pane.scrollTop = tab.scroll || 0;
    // Budget enforcement already paints the final strip. Move focus before
    // smooth scrolling so neither focus nor a second paint cancels the reveal.
    enforceBudget();
    if (focus) $('panel-tabstrip').querySelector('.panel-tab.active')?.focus({ preventScroll: true });
    revealActiveTab();
  }

  function dropTab(ts, tab, opts = {}) {
    if (tab.agent && tab.threadId) {
      api.browserAgent?.closed?.({ threadId: tab.threadId, tabId: tab.id }).catch(() => {});
    }
    // keepAlive protects a working guest from eviction, not explicit closure.
    tab.keepAlive = false;
    if (tab.kind === 'side') window.SideChat?.dispose(tab);
    sleepTab(tab);
    removePageHost(tab);
    const i = ts.tabs.indexOf(tab);
    if (i < 0) return;
    ts.tabs.splice(i, 1);
    if (tab.pane) { tab.pane.remove(); tab.pane = null; }
    schedulePageSync();
    if (!ts.tabs.length) {
      const outputs = makeTab(ts, { kind: 'outputs', title: tr('成果'), pinned: true });
      ts.active = outputs.id;
    } else if (ts.active === tab.id) {
      ts.active = ts.tabs[Math.min(i, ts.tabs.length - 1)].id;
    }
    if (opts.render !== false) {
      renderTabStrip(true);
      revealActiveTab();
      renderBody();
      enforceBudget();
    }
  }

  /** Keep the visible tab and the newest N-1 others; tombstone the rest. */
  async function requestCloseTab(ts, tab) {
    const editor = tab.live?.editor;
    if (editor && !(await editor.confirmClose())) return;
    if (!editor && tab.textDraft && !(await window.UI.dialog({
      title: tr('放弃未保存的修改？'), body: tab.path, confirmText: tr('放弃修改'), danger: true
    }))) return;
    dropTab(ts, tab);
  }

  function enforceBudget() {
    const active = activeTab();
    const pools = { url: [], file: [] };
    for (const ts of state.threads.values()) {
      for (const tab of ts.tabs) {
        if (!tab.live || tab === active || tab.keepAlive) continue;
        if (tab.kind === 'url') {
          // An unused start page should not evict an actual browsing session.
          if (!tab.url && !tab.agent && !tab.agentBound && !tab.live.navigating) sleepTab(tab);
          else pools.url.push(tab);
        }
        else if (tab.kind === 'file') pools.file.push(tab);
      }
    }
    const keep = (list, max, activeCounts) => {
      const room = Math.max(0, max - (activeCounts ? 1 : 0));
      list.sort((a, b) => b.lastActive - a.lastActive);
      for (const tab of list.slice(room)) sleepTab(tab);
    };
    keep(pools.url, LIMITS.webviews, Boolean(active && active.kind === 'url'));
    keep(pools.file, LIMITS.fileViews, Boolean(active && active.kind === 'file'));
    enforceTotal();
    // Tombstoned tabs show a subdued marker in the strip.
    renderTabStrip();
  }

  function enforceTotal() {
    let total = 0;
    // Every conversation has an automatic, non-closable Outputs tab. Merely
    // visiting conversations must not evict the user's actual tabs.
    for (const ts of state.threads.values()) total += ts.tabs.filter((tab) => !tab.pinned).length;
    if (total <= LIMITS.tabsTotal) return;
    const all = [];
    for (const ts of state.threads.values()) {
      for (const tab of ts.tabs) if (!tab.pinned && !tab.textDraft && !tab.keepAlive && tab !== activeTab()) all.push({ ts, tab });
    }
    all.sort((a, b) => a.tab.lastActive - b.tab.lastActive);
    for (const { ts, tab } of all) {
      if (total <= LIMITS.tabsTotal) break;
      if (tab.live) sleepTab(tab);
      dropTab(ts, tab, { render: false });
      total -= 1;
    }
  }

  function captureScroll(tab) {
    if (!tab) return;
    if (tab.pane && !tab.pane.classList.contains('fp-embedded-host')) tab.scroll = tab.pane.scrollTop;
    if (tab.kind === 'file' && tab.live && tab.live.scrollTop) {
      try { tab.innerScroll = tab.live.scrollTop(); } catch (_) {}
    }
    if (tab.kind === 'url' && tab.live && tab.live.webview) {
      const view = tab.live.webview;
      if (typeof view.executeJavaScript === 'function') {
        view.executeJavaScript('window.scrollY').then((y) => { tab.innerScroll = Number(y) || 0; }).catch(() => {});
      }
    }
  }

  /** Release the renderer but keep the tab: this is the tombstone. */
  function sleepTab(tab) {
    if (!tab) return;
    if (tab.kind === 'outputs' || tab.kind === 'diff') {
      // These lists rebuild on every activation anyway. Don't retain a hidden
      // DOM tree (and its handlers) for each conversation visited.
      tab.pane?.remove();
      tab.pane = null;
      return;
    }
    if (!tab.live) return;
    // AI tabs stay alive while the panel is folded: closing the panel must not
    // pull the page out from under a running agent.
    if (tab.keepAlive) return;
    if (tab.live.webview) {
      if (!tab.url && tab.pane) {
        tab.startDraft = tab.pane.querySelector('.browser-start-input')?.value || '';
        tab.addressDraft = tab.pane.querySelector('.browser-addr')?.value || '';
      }
      tab._watchSeq = (tab._watchSeq || 0) + 1;
      clearTimeout(tab._agentStateTimer);
      tab._agentStateTimer = null;
      for (const [id, timer] of Object.entries(tab._annTimers || {})) {
        clearTimeout(timer);
        delete tab._annSigs[id];
      }
      tab._annTimers = {};
      scheduleTabsReport();
    }
    tab.live.editor?.destroy();
    if (window.FilePreview && tab.pane) window.FilePreview.closeIn(tab.pane);
    if (tab.pane && !tab.pane.classList.contains('fp-embedded-host')) tab.scroll = tab.pane.scrollTop;
    pauseMedia(tab.pane);
    if (tab.live.view && typeof tab.live.view.destroy === 'function') {
      try { tab.live.view.destroy(); } catch (_) {}
    }
    if (tab.live.webview) {
      try { tab.live.webview.remove(); } catch (_) {}
      try { tab.live.webview.destroy && tab.live.webview.destroy(); } catch (_) {}
    }
    tab.live = null;
    tab.sleeping = true;
    if (tab.pane) { tab.pane.remove(); tab.pane = null; }
    removePageHost(tab);
  }

  // ---- Chrome ---------------------------------------------------------------

  function updateToggleButton() {
    const btn = $('btn-toggle-panel');
    if (!btn) return;
    const on = isOpen();
    btn.classList.toggle('active', on);
    // A folded panel hides the page the AI is working in; say that there is one.
    btn.classList.toggle('agent-live', !on && agentBusyThreads.has(state.threadId));
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function persistOpen(on) {
    try { localStorage.setItem(OPEN_KEY, on ? '1' : '0'); } catch (_) {}
  }

  function tabIcon(tab) {
    if (tab.kind === 'outputs') return 'folderOpen';
    if (tab.kind === 'project') return 'folder';
    if (tab.kind === 'diff') return 'edit';
    if (tab.kind === 'url') return 'globe';
    if (tab.kind === 'side') return 'sideChat';
    return fileKind(tab.path)[0];
  }

  function createTabButton(ts, tab) {
    const close = h('button.panel-tab-close', {
      type: 'button',
      title: tr('关闭标签页'),
      'aria-label': tr('关闭标签页'),
      html: '<svg viewBox="0 0 16 16" width="10" height="10"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>'
    });
    close.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      requestCloseTab(ts, tab);
    });
    const btn = h('div.panel-tab', {
      role: 'tab', 'data-id': tab.id, 'data-pinned': String(tab.pinned)
    },
    h('span.panel-tab-icon', { html: icon(tabIcon(tab)) }),
    h('span.panel-tab-title'),
    close);
    btn.addEventListener('click', () => activate(tab.id));
    btn.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); requestCloseTab(ts, tab); } });
    btn.addEventListener('keydown', (e) => {
      if (e.target !== btn) return;
      const index = ts.tabs.indexOf(tab);
      let next;
      if (e.key === 'Enter' || e.key === ' ') next = tab;
      else if (e.key === 'ArrowLeft') next = ts.tabs[Math.max(0, index - 1)];
      else if (e.key === 'ArrowRight') next = ts.tabs[Math.min(ts.tabs.length - 1, index + 1)];
      else if (e.key === 'Home') next = ts.tabs[0];
      else if (e.key === 'End') next = ts.tabs.at(-1);
      if (!next) return;
      e.preventDefault();
      activate(next.id, { focus: true });
    });
    return btn;
  }

  function renderTabStrip(animate = false) {
    const strip = $('panel-tabstrip');
    if (!strip) return;
    const ts = threadState();
    const switched = stripOwner !== ts;
    if (switched) {
      if (stripOwner) stripOwner.stripScroll = strip.scrollLeft;
      endTabDrag(false);
      stripOwner = ts;
    }
    const old = new Map(stripTabs(strip).map((el) => [el.dataset.id, el]));
    const move = animate && !switched && !reduceMotion();
    const positions = move ? new Map([...old].map(([id, el]) => [id, el.getBoundingClientRect().left + strip.scrollLeft])) : null;
    const order = ts.tabs.map((tab) => {
      const known = old.get(tab.id);
      const btn = known || createTabButton(ts, tab);
      // Start a new tab at zero width before its neighbours are measured, so
      // they make room by shrinking instead of jumping to their final places.
      if (!known && move) enterTab(btn);
      old.delete(tab.id);
      const active = tab.id === ts.active;
      const sleeping = tab.sleeping && !tab.live;
      btn.classList.toggle('active', active);
      btn.classList.toggle('sleeping', sleeping);
      btn.classList.toggle('agent', Boolean(tab.agent || tab.agentBound));
      btn.tabIndex = active ? 0 : -1;
      btn.setAttribute('aria-selected', String(active));
      btn.title = `${tab.title}${(tab.agent || tab.agentBound) ? tr('（AI 正在操作）') : ''}${sleeping ? tr('（已休眠，切换后重新加载）') : ''}`;
      btn.querySelector('.panel-tab-title').textContent = `${tab.title || tr('未命名')}${tab.textDraft ? ' •' : ''}`;
      // Like a pinned tab in Safari: just the icon once there is anything beside it.
      const compact = tab.pinned && ts.tabs.length > 1;
      btn.classList.toggle('compact', compact);
      btn.setAttribute('aria-label', btn.title);
      const close = btn.querySelector('.panel-tab-close');
      close.hidden = compact || (tab.kind === 'outputs' && ts.tabs.length === 1);
      close.tabIndex = active ? 0 : -1;
      return btn;
    });
    for (const btn of old.values()) { if (move) leaveTab(btn); else btn.remove(); }
    if (switched) strip.querySelectorAll('.panel-tab-ghost').forEach((ghost) => ghost.remove());
    let at = strip.firstElementChild;
    for (const btn of order) {
      while (at?.classList.contains('panel-tab-ghost')) at = at.nextElementSibling;
      if (at === btn) at = at.nextElementSibling;
      else strip.insertBefore(btn, at);
    }
    if (switched) strip.scrollLeft = ts.stripScroll || 0;
    if (positions) {
      for (const btn of order) {
        if (btn === tabDrag?.button || !positions.has(btn.dataset.id)) continue;
        btn._slide?.cancel();
        const dx = positions.get(btn.dataset.id) - btn.getBoundingClientRect().left - strip.scrollLeft;
        if (Math.abs(dx) > 1) {
          btn._slide = btn.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
            { duration: 210, easing: 'cubic-bezier(.22,1,.36,1)' });
        }
      }
    }
    updateTabEdges(strip);
    scheduleTabsReport();
  }

  const stripTabs = (strip) => [...strip.children].filter((el) => el.classList.contains('panel-tab'));

  function enterTab(btn) {
    if (reduceMotion() || btn.classList.contains('entering')) return;
    btn.classList.add('entering');
    btn.addEventListener('animationend', (e) => {
      if (e.target !== btn) return;
      btn.classList.remove('entering');
      if (btn.classList.contains('active')) revealActiveTab();
    });
  }

  /** The closed tab folds to nothing while the others grow into its place. */
  function leaveTab(btn) {
    const width = btn.offsetWidth;
    btn._slide?.cancel();
    btn.classList.replace('panel-tab', 'panel-tab-ghost');
    btn.classList.remove('entering');
    btn.setAttribute('aria-hidden', 'true');
    btn.inert = true;
    btn.removeAttribute('data-id');
    btn.removeAttribute('role');
    const done = () => { btn.remove(); revealActiveTab(); };
    btn.animate([{ width: `${width}px`, opacity: 1 }, { width: '0px', opacity: 0 }],
      { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' }).finished.then(done, done);
  }

  function updateTabEdges(strip) {
    strip.classList.toggle('can-scroll-left', strip.scrollLeft > 2);
    strip.classList.toggle('can-scroll-right', strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 2);
  }

  function revealActiveTab() {
    const strip = $('panel-tabstrip');
    const tab = strip?.querySelector('.panel-tab.active');
    if (!tab || tabDrag?.started || !strip.clientWidth) return;
    const padding = 6;
    const left = tab.offsetLeft - padding;
    const right = tab.offsetLeft + tab.offsetWidth + padding;
    const target = tab === strip.lastElementChild ? strip.scrollWidth - strip.clientWidth
      : tab === strip.firstElementChild ? 0
      : left < strip.scrollLeft ? left : right > strip.scrollLeft + strip.clientWidth ? right - strip.clientWidth : null;
    if (target !== null) strip.scrollTo({ left: target, behavior: reduceMotion() ? 'instant' : 'smooth' });
  }

  function slideTabDrag() {
    const drag = tabDrag;
    if (!drag?.started) return;
    drag.frame = 0;
    const { strip, button, ts } = drag;
    const box = strip.getBoundingClientRect();
    const distance = drag.x - box.left;
    const previousScroll = strip.scrollLeft;
    if (distance < 26) strip.scrollLeft -= Math.min(15, (26 - distance) / 2);
    else if (distance > box.width - 26) strip.scrollLeft += Math.min(15, (distance - box.width + 26) / 2);
    const center = distance + strip.scrollLeft - drag.grab + button.offsetWidth / 2;
    const siblings = stripTabs(strip).filter((el) => el !== button);
    const to = siblings.filter((el) => el.dataset.pinned === 'true' || center > el.offsetLeft + el.offsetWidth / 2).length;
    const from = ts.tabs.indexOf(drag.tab);
    if (to !== from && from >= 0) {
      ts.tabs.splice(from, 1);
      ts.tabs.splice(to, 0, drag.tab);
      renderTabStrip(true);
    }
    const translate = distance + strip.scrollLeft - drag.grab - button.offsetLeft;
    button.style.transform = `translateX(${translate}px)`;
    if (strip.scrollLeft !== previousScroll) drag.frame = window.UI.frames.requestAnimationFrame(slideTabDrag);
  }

  function endTabDrag(animate = true) {
    const drag = tabDrag;
    tabDrag = null;
    if (!drag?.started) return false;
    window.UI.frames.cancelAnimationFrame(drag.frame);
    const { strip, button, pointerId } = drag;
    if (strip.hasPointerCapture(pointerId)) strip.releasePointerCapture(pointerId);
    const from = button.style.transform;
    button.style.transform = '';
    button.classList.remove('dragging');
    strip.classList.remove('reordering');
    if (animate && from && !reduceMotion()) {
      button._slide = button.animate([{ transform: from }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
    return true;
  }

  function bindTabStrip(strip) {
    let suppressClick = false;
    strip.addEventListener('scroll', () => updateTabEdges(strip), { passive: true });
    if (window.ResizeObserver) new ResizeObserver(() => { updateTabEdges(strip); revealActiveTab(); }).observe(strip);
    strip.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || e.ctrlKey || strip.scrollWidth <= strip.clientWidth) return;
      const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? strip.clientWidth : 1;
      strip.scrollLeft += e.deltaY * factor;
      e.preventDefault();
    }, { passive: false });
    strip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.pointerType === 'touch' || e.target.closest('button')) return;
      const button = e.target.closest('.panel-tab');
      const ts = threadState();
      const tab = ts.tabs.find((entry) => entry.id === button?.dataset.id);
      if (!tab || tab.pinned) return;
      endTabDrag(false);
      tabDrag = { strip, ts, tab, button, pointerId: e.pointerId, start: e.clientX, grab: e.clientX - button.getBoundingClientRect().left };
    });
    strip.addEventListener('pointermove', (e) => {
      const drag = tabDrag;
      if (!drag || drag.pointerId !== e.pointerId) return;
      if (!drag.started) {
        if (Math.abs(e.clientX - drag.start) < 6) return;
        drag.started = true;
        drag.button._slide?.cancel();
        drag.button.classList.remove('entering');
        drag.button.classList.add('dragging');
        strip.classList.add('reordering');
        strip.setPointerCapture(e.pointerId);
      }
      drag.x = e.clientX;
      if (!drag.frame) drag.frame = window.UI.frames.requestAnimationFrame(slideTabDrag);
    });
    strip.addEventListener('pointerup', (e) => {
      if (tabDrag?.pointerId !== e.pointerId) return;
      if (tabDrag.started) {
        tabDrag.x = e.clientX;
        window.UI.frames.cancelAnimationFrame(tabDrag.frame);
        slideTabDrag();
      }
      if (endTabDrag()) {
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
      }
    });
    strip.addEventListener('pointerleave', () => { if (!tabDrag?.started) tabDrag = null; });
    strip.addEventListener('pointercancel', () => endTabDrag(false));
    strip.addEventListener('lostpointercapture', () => endTabDrag(false));
    strip.addEventListener('click', (e) => {
      if (suppressClick) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }

  function animateNewTab(tab) {
    const strip = $('panel-tabstrip');
    const el = strip && strip.querySelector(`[data-id="${tab.id}"]`);
    if (el) enterTab(el);
  }

  function updateExpandButton() {
    const btn = $('btn-browser-expand');
    if (!btn) return;
    const tab = activeTab();
    const show = Boolean(tab && tab.kind === 'url' && tab.url);
    btn.hidden = !show;
    btn.disabled = !show;
  }

  function browserTabUrl(tab) {
    try {
      const live = tab && tab.live && tab.live.webview;
      const current = live && typeof live.getURL === 'function' ? live.getURL() : '';
      if (current && current !== 'about:blank') return current;
    } catch (_) {}
    return tab ? tab.url : '';
  }

  function openBrowserWindow(tab) {
    if (!tab || tab.kind !== 'url') return;
    const url = browserTabUrl(tab);
    if (!url) return;
    const open = api.browserWindow && api.browserWindow.open;
    if (!open) {
      toast(tr('无法打开独立窗口'), { kind: 'error' });
      return;
    }
    Promise.resolve(open({
      url, localPreview: Boolean(tab.localPreview), mobile: Boolean(tab.mobile)
    })).catch((err) => toast(err && err.message ? err.message : tr('无法打开独立窗口'), { kind: 'error' }));
  }

  function renderBody() {
    const ts = threadState();
    const active = activeTab();
    updateExpandButton();
    for (const other of state.threads.values()) {
      for (const tab of other.tabs) {
        if (!tab.pane) continue;
        // AI pages are parked, never collapsed; see syncPages().
        if (isAgentTab(tab)) continue;
        const hidden = !(other === ts && tab === active);
        if (hidden && (tab.kind === 'outputs' || tab.kind === 'diff')) {
          sleepTab(tab);
          continue;
        }
        if (hidden && !tab.pane.hidden) pauseMedia(tab.pane);
        tab.pane.hidden = hidden;
      }
    }
    schedulePageSync();
    if (!active) return;
    const pane = paneFor(active);
    pane.hidden = false;
    if (active.kind === 'outputs') renderOutputsPane(pane);
    else if (active.kind === 'project') renderProjectPane(active, pane);
    else if (active.kind === 'diff') renderDiffPane(active, pane);
    else if (active.kind === 'file') renderFilePane(active, pane);
    else if (active.kind === 'side') window.SideChat?.render(active, pane);
    else if (active.kind === 'url') {
      renderUrlPane(active, pane);
      syncAnnotButton(active);
      // A background navigation deliberately skips annotation injection.
      // Re-arm it on every way back to the page, not only a tab click.
      if (active.live?.ready) startWebWatch(active, active.live.webview);
    }
  }

  function pauseMedia(pane) {
    pane?.querySelectorAll('.file-preview-media').forEach((media) => media.pause());
  }

  // ---- Page hosts -----------------------------------------------------------
  // Every web page lives in its own fixed host on <body>, laid over the panel
  // (or, enlarged, over the whole window). Showing it somewhere else only moves
  // the host: a <webview> that changes parent is torn down and reloaded, which
  // lost the user's page and every ref the AI held whenever a tab was borrowed.
  //
  // An AI page keeps a 1280×800 desktop layout; a 380px panel would make every
  // site serve its mobile layout. browser-viewport.js fits that layout into the
  // frame. CSS "transform: scale()" is not used on a visible page: a scaled
  // <webview> keeps its unscaled hit region, so clicks land in the wrong place.
  //
  // A parked AI host stays inside the window as a tiny, almost transparent
  // thumbnail. A webview that is hidden, off screen or under filter: opacity(0)
  // stops producing frames: timers based on requestAnimationFrame stall, clicks
  // wait for an answer that never comes, and screenshots are empty.
  const AGENT_VIEW = { width: 1280, height: 800 };
  const AGENT_PARK = { width: 32, height: 20 };
  const pageHosts = new Map(); // tab id -> { host, tab }
  let expandedId = '';
  let pageSyncFrame = 0;
  let pageSyncTimer = 0;
  let pageSyncUntil = 0;
  let pageResizeObserver = null;

  const isAgentTab = (tab) => Boolean(tab && (tab.agent || tab.agentBound));

  function pageHostBox() {
    const el = body();
    return { width: (el && el.clientWidth) || AGENT_VIEW.width, height: (el && el.clientHeight) || AGENT_VIEW.height };
  }

  function sizeHost(host, { width, height }) {
    host.style.width = `${Math.max(1, Math.round(width))}px`;
    host.style.height = `${Math.max(1, Math.round(height))}px`;
  }

  function pageHost(tab) {
    const known = pageHosts.get(tab.id);
    if (known) return known.host;
    const host = h('div.browser-host', { id: `browser-host-${tab.id}`, 'data-tab': tab.id });
    sizeHost(host, pageHostBox());
    document.body.appendChild(host);
    pageHosts.set(tab.id, { host, tab });
    if (pageHosts.size === 1) {
      if (window.ResizeObserver) {
        pageResizeObserver = new ResizeObserver(queuePageSync);
        pageResizeObserver.observe(body());
      }
      window.addEventListener('resize', queuePageSync);
    }
    return host;
  }

  function removePageHost(tab) {
    const known = pageHosts.get(tab.id);
    if (!known) return;
    known.host.remove();
    pageHosts.delete(tab.id);
    if (expandedId === tab.id) expandedId = '';
    if (pageHosts.size) return;
    pageResizeObserver?.disconnect();
    pageResizeObserver = null;
    window.removeEventListener('resize', queuePageSync);
    cancelAnimationFrame(pageSyncFrame);
    pageSyncFrame = 0;
    clearTimeout(pageSyncTimer);
  }

  function parkPage(host, tab) {
    host.hidden = false;
    host.classList.remove('on-stage');
    const width = host.offsetWidth || AGENT_VIEW.width;
    const height = host.offsetHeight || AGENT_VIEW.height;
    const scale = Math.min(1, AGENT_PARK.width / width, AGENT_PARK.height / height);
    host.style.left = `${Math.max(0, window.innerWidth - Math.round(width * scale) - 2)}px`;
    host.style.top = `${Math.max(0, window.innerHeight - Math.round(height * scale) - 2)}px`;
    host.style.transform = `scale(${scale})`;
    tab.live?.viewport?.layout();
  }

  function stagePage(host, tab, box) {
    host.hidden = false;
    host.classList.add('on-stage');
    host.style.left = `${Math.round(box.left)}px`;
    host.style.top = `${Math.round(box.top)}px`;
    host.style.transform = '';
    sizeHost(host, box);
    tab.live?.viewport?.layout();
  }

  function queuePageSync() {
    if (!pageHosts.size || pageSyncFrame) return;
    pageSyncFrame = requestAnimationFrame(() => {
      pageSyncFrame = 0;
      syncPages();
      if (performance.now() < pageSyncUntil) queuePageSync();
    });
  }

  function schedulePageSync() {
    if (!pageHosts.size) return;
    // Once now, so a panel toggle never depends on a throttled timer; then along
    // with the panel's open/close animation, and once more after it settled.
    syncPages();
    pageSyncUntil = performance.now() + 400;
    queuePageSync();
    clearTimeout(pageSyncTimer);
    pageSyncTimer = setTimeout(syncPages, 420);
  }

  function syncPages() {
    const active = isOpen() ? activeTab() : null;
    const stage = active && active.kind === 'url' && active.pane ? active : null;
    if (expandedId && expandedId !== stage?.id) {
      const previous = pageHosts.get(expandedId)?.tab;
      const follow = previous?.agent && stage?.agent && previous.threadId === stage.threadId;
      setExpanded(follow ? stage : null);
    }
    for (const { host, tab } of [...pageHosts.values()]) {
      if (!tab.pane) { removePageHost(tab); continue; }
      host.classList.toggle('agent-browser-host', isAgentTab(tab));
      tab.pane.classList.toggle('mobile-mode', Boolean(tab.mobile) && !isAgentTab(tab));
      const box = tab !== stage ? null
        : tab.id === expandedId ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
        : body().getBoundingClientRect();
      if (box && box.width && box.height) stagePage(host, tab, box);
      else if (isAgentTab(tab)) parkPage(host, tab);
      else { host.hidden = true; host.classList.remove('on-stage'); }
    }
  }

  /** Enlarge a page over the whole window, or fold it back with null. */
  function setExpanded(tab) {
    const previous = pageHosts.get(expandedId);
    expandedId = tab ? tab.id : '';
    if (previous && previous.tab !== tab) {
      previous.host.classList.remove('expanded');
      sizeHost(previous.host, pageHostBox());
      previous.tab.live?.viewport?.use('default');
    }
    if (!tab) return;
    // The composer is covered now; keystrokes must not keep going there.
    if (!previous) {
      document.activeElement?.blur?.();
      lastUserFocus = null;
    }
    pageHost(tab).classList.add('expanded');
    tab.live?.viewport?.use('expanded');
  }

  function toggleExpanded(tab) {
    if (!tab || tab.kind !== 'url' || !tab.url || !tab.pane) return;
    setExpanded(expandedId === tab.id ? null : tab);
    schedulePageSync();
  }

  function paneFor(tab) {
    if (!tab.pane) {
      tab.pane = h('div.panel-pane', { 'data-kind': tab.kind });
      (tab.kind === 'url' ? pageHost(tab) : body()).appendChild(tab.pane);
    }
    return tab.pane;
  }

  // ---- What the AI is doing on a page ----------------------------------------

  function activityText({ action, name }) {
    switch (action) {
      case 'click': return name ? tr('正在点击「{0}」', [name]) : tr('正在点击页面');
      case 'hover': return name ? tr('正在查看「{0}」', [name]) : tr('正在移动指针');
      case 'type': return tr('正在输入文字');
      case 'press': return tr('正在按 {0} 键', [name || 'Enter']);
      case 'scroll': return tr('正在滚动页面');
      case 'select': return tr('正在选择选项');
      case 'wait': return tr('正在等待页面');
      case 'read': return tr('正在阅读页面');
      case 'screenshot': return tr('正在截图');
      case 'open': return tr('正在打开 {0}', [name || '']);
      default: return tr('正在操作网页');
    }
  }

  function showActivity({ threadId, tabId, action, name, x, y } = {}) {
    const tab = state.threads.get(threadId)?.tabs.find((t) => t.id === tabId);
    const live = tab?.live;
    if (!live?.activity) return;
    live.activity.querySelector('span').textContent = `AI ${activityText({ action, name })}`;
    live.activity.classList.add('show');
    hideActivity(tab, 6000);
    if (typeof x !== 'number' || typeof y !== 'number') return;
    const { cursor, holder } = live;
    cursor.style.color = cursorColor(threadId);
    live.point = { x, y };
    const at = placeCursor(live);
    if (!at) return;
    cursor.classList.add('show');
    cursor.classList.remove('press');
    if (action === 'click') { void cursor.offsetWidth; cursor.classList.add('press'); }
    // Follow the AI when it works outside the part the user zoomed in on.
    const hiddenPoint = at.x < holder.scrollLeft || at.x > holder.scrollLeft + holder.clientWidth ||
      at.y < holder.scrollTop || at.y > holder.scrollTop + holder.clientHeight;
    if (live.viewport.frame?.cropped && hiddenPoint && !holder.querySelector('.panning')) {
      holder.scrollTo({ left: at.x - holder.clientWidth / 2, top: at.y - holder.clientHeight / 2, behavior: reduceMotion() ? 'instant' : 'smooth' });
    }
  }

  // Also after every zoom: a cursor left at its old place beyond the page would
  // stretch the holder's scroll area.
  function placeCursor(live) {
    const at = live?.point && live.viewport.locate(live.point.x, live.point.y);
    const { viewWidth, viewHeight } = live.viewport.frame || {};
    if (!at) return null;
    if (live.point.x > viewWidth || live.point.y > viewHeight) {
      live.point = null;
      live.cursor.classList.remove('show');
      return null;
    }
    live.cursor.style.left = `${at.x}px`;
    live.cursor.style.top = `${at.y}px`;
    return at;
  }

  function hideActivity(tab, delay) {
    const live = tab.live;
    if (!live?.activity) return;
    clearTimeout(live.activityTimer);
    live.activityTimer = setTimeout(() => {
      live.activity.classList.remove('show');
      live.cursor.classList.remove('show', 'press');
    }, delay);
  }

  // ---- Outputs list ---------------------------------------------------------

  function renderOutputsPane(pane) {
    pane.innerHTML = '';
    const list = state.view?.displayOutputs || state.view?.outputs || [];
    if (list.length) window.OutputList?.refresh?.(state.view);
    if (!list.length) {
      pane.appendChild(h('div.panel-empty', null,
        h('div.panel-empty-icon', { html: icon('file') }),
        h('p', { text: tr('这里会列出智能体在本会话中生成或修改的文件。') })));
      return;
    }
    const ul = h('div.output-list');
    list.forEach((o, i) => {
      const [ic, kind] = fileKind(o.path);
      const row = h('button.output-row', { type: 'button', 'data-file-path': o.path, style: `animation-delay:${Math.min(i, 8) * 25}ms`, onclick: () => openOutputs(state.view, o.path) });
      row.innerHTML = `<span class="output-icon">${icon(ic)}</span><span class="output-text"><span class="output-name">${esc(basename(o.path))}</span><span class="output-sub">${esc(kind)} · ${formatSize(o.size)} · ${esc(relativeTime(o.mtimeMs / 1000))}${folderOf(o.rel) ? ` · ${esc(folderOf(o.rel))}` : ''}</span></span><span class="badge">${o.created ? tr('新建') : tr('已修改')}</span>`;
      ul.appendChild(row);
    });
    pane.appendChild(ul);
  }

  function mergeProjectRows(rows, added) {
    const unique = new Map(rows.map(row => [row.name, row]));
    for (const row of added) unique.set(row.name, row);
    return [...unique.values()].sort((a, b) => Number(b.directory) - Number(a.directory) ||
      a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name !== b.name)));
  }

  api.on.projectFileReceived?.((event) => {
    for (const group of state.threads.values()) for (const tab of group.tabs) {
      const current = tab.project;
      if (!current || event.projectId !== current.info.id || event.root !== (current.root || current.info.path) ||
          JSON.stringify(event.parts) !== JSON.stringify(current.parts)) continue;
      const row = { name: event.name, size: event.size, path: event.path, directory: false };
      current.received = row;
      current.duringLoad?.set(row.name, row);
      if (current.rows) current.rows = mergeProjectRows(current.rows, [row]);
      if (tab.pane && !tab.pane.hidden && isOpen()) {
        const top = tab.pane.scrollTop;
        renderProjectPane(tab, tab.pane);
        tab.pane.scrollTop = top;
      }
    }
  });

  function renderProjectPane(tab, pane) {
    const current = tab.project;
    const button = (label, glyph, onclick, disabled = false) => h('button.mini-btn', {
      type: 'button', title: tr(label), 'aria-label': tr(label), html: icon(glyph), onclick, disabled
    });
    const reload = () => {
      current.rows = null;
      current.next = null;
      current.error = '';
      current.received = null;
      renderProjectPane(tab, pane);
    };
    const roots = [current.info.path, ...(current.info.folders || [])];
    const header = h('div.project-files-head', null,
      button('返回上级目录', 'chevronLeft', () => { current.parts.pop(); reload(); pane.scrollTop = 0; }, !current.parts.length || current.loading),
      h('span.preview-name', { text: current.parts.join(' / ') || current.info.name, title: current.root || roots[0] }),
      button('刷新', 'refresh', reload, current.loading));
    if (roots.length > 1) {
      const selector = h('select.project-files-roots', { 'aria-label': tr('项目文件夹'), disabled: current.loading });
      roots.forEach((root) => selector.appendChild(h('option', { value: root, text: basename(root) || root, title: root })));
      selector.value = current.root || roots[0];
      selector.addEventListener('change', () => {
        current.root = selector.value;
        current.parts = [];
        reload();
      });
      header.appendChild(selector);
    }
    const received = current.received;
    const arrival = received && h('div.project-files-head', { role: 'status' },
      h('span.preview-name', { text: tr('手机已上传：{0}', [received.name]) }),
      button('在文件夹中显示', 'folder', () => api.showInFolder(received.path)));
    const table = h('div.project-files-list', null,
      h('div.project-files-row.project-files-labels', null,
        h('span', { text: tr('名称') }), h('span', { text: tr('大小') }), h('span', { text: tr('操作') })));
    const load = async (after) => {
      if (current.loading) return;
      current.loading = true;
      current.duringLoad = new Map();
      current.error = '';
      renderProjectPane(tab, pane);
      try {
        const page = await api.projects.files({ projectId: current.info.id, root: current.root, parts: current.parts, after });
        current.rows = mergeProjectRows(after ? current.rows : [], [...page.items, ...current.duringLoad.values()]);
        current.next = page.next;
      } catch (err) {
        current.error = err.message;
      } finally {
        current.loading = false;
        current.duringLoad = null;
        if (tab.pane === pane && tab.project === current) renderProjectPane(tab, pane);
      }
    };
    const open = (entry) => {
      if (entry.directory) {
        if (!current.loading) { current.parts.push(entry.name); reload(); pane.scrollTop = 0; }
      } else {
        openOutputs(state.view, entry.path, tab.id);
      }
    };
    for (const entry of current.rows || []) {
      const [glyph] = entry.directory ? ['folder'] : fileKind(entry.name);
      table.appendChild(h('div.project-files-row', null,
        h('button.output-row', { type: 'button', title: entry.name, disabled: entry.directory && current.loading, onclick: () => open(entry) },
          h('span.output-icon', { html: icon(glyph) }), h('span.output-name', { text: entry.name })),
        h('span', { text: entry.directory ? '—' : formatSize(entry.size) }),
        h('div.project-files-actions', null,
          button('在文件夹中显示', 'folder', () => api.showInFolder(entry.path)))));
    }
    if (current.loading) table.appendChild(h('p.project-files-status', { text: tr('正在加载…'), role: 'status' }));
    else if (current.error) table.appendChild(h('p.project-files-status', { text: current.error, role: 'alert' }));
    else if (current.rows && !current.rows.length && !current.next) {
      table.appendChild(h('p.project-files-status', { text: tr('此文件夹没有可显示的文件') }));
    }
    if (current.next && !current.loading) {
      table.appendChild(h('button.btn', { type: 'button', text: tr('加载更多'), onclick: () => void load(current.next) }));
    }
    pane.replaceChildren(header, ...(arrival ? [arrival] : []), table);
    if (!current.rows && !current.loading && !current.error) void load();
  }

  // ---- File preview ---------------------------------------------------------

  async function renderFilePane(tab, pane) {
    if (tab.live) return;
    pane.innerHTML = '';
    const head = h('div.preview-head');
    head.appendChild(h('button.mini-btn', { type: 'button', title: tr('返回列表'), html: icon('chevronRight', 'flip'), onclick: () => {
      const ts = threadState();
      activate((ts.tabs.find((candidate) => candidate.id === tab.returnTabId) || ensureTab(ts, 'outputs')).id);
    } }));
    head.appendChild(h('span.preview-name', { text: basename(tab.path), title: tab.path }));
    // `file` is read lazily: a preview may recover a differently named path
    // (a bare link resolved to the file the agent actually wrote), and every
    // action in the toolbar must follow the tab to that path.
    const actions = window.PreviewActions.toolbar({ file: () => tab.path, api, detached: () => api.preview.openWindow(tab.path),
      inBrowser: window.Features.isBrowserPreviewFile(tab.path) ? () => openFileInBrowser(tab.path) : null });
    head.appendChild(actions.element);
    const content = h('div.preview-body', { html: tr('<div class="loading">正在加载预览…</div>') });
    pane.append(head, content);
    const live = tab.live = { plain: true };

    let data;
    try {
      data = await api.outputs.preview(tab.path);
    } catch (err) {
      if (tab.pane !== pane) return;
      content.textContent = '';
      const box = h('div.panel-empty');
      box.appendChild(h('div.panel-empty-icon', { html: icon('file') }));
      const denied = /只能预览|Only files in the workspace/.test(err.message);
      box.appendChild(h('p', { text: err.message.includes('ENOENT') ? tr('本地未找到该文件') : denied ? err.message : tr('无法预览该文件') }));
      if (err.message.includes('ENOENT')) {
        box.appendChild(h('p', { text: tr('相对链接按当前工作目录解析，~/ 指向家目录。该引用可能属于远程服务器、尚未生成，或文件已被移动；远程文件需先下载到本地才能预览。') }));
      }
      box.appendChild(h('div.preview-path', { text: tab.path }));
      content.appendChild(box);
      tab.sleeping = false;
      return;
    }
    if (tab.pane !== pane || !tab.live) return;
    if (data.path && data.path !== tab.path) {
      tab.path = data.path;
      tab.title = basename(tab.path);
      const nameEl = head.querySelector('.preview-name');
      if (nameEl) { nameEl.textContent = tab.title; nameEl.title = tab.path; }
      renderTabStrip();
    }
    content.innerHTML = '';
    content.classList.add('fade-in');
    if (data.contentOnly) content.appendChild(h('div.preview-note', { text: tr('内容预览，完整排版请下载后查看') }));
    if (window.PreviewActions.textData(data)) {
      const edit = async () => {
        if (live.editor) return live.editor.close();
        if (live.opening) return;
        const host = h('div.panel-text-editor');
        pane.appendChild(host);
        live.opening = true;
        try {
          const editor = await window.TextPreviewEditor.open(host, {
            file: tab.path, api, draft: tab.textDraft,
            onChange: (draft) => {
              const changed = Boolean(tab.textDraft) !== Boolean(draft);
              tab.textDraft = draft;
              if (changed) renderTabStrip();
            },
            onSaved: (text) => {
              const source = content.querySelector('[data-preview-source]');
              if (!source) return;
              if (data.kind === 'markdown') source.innerHTML = window.Markdown.render(text);
              else source.textContent = text;
            },
            onClose: () => {
              live.editor = null;
              tab.editMode = false;
              host.remove();
              content.hidden = false;
              actions.mode(tab.textDraft ? '继续编辑' : '编辑文本', edit);
            }
          });
          if (!editor || tab.live !== live) { editor?.destroy(); host.remove(); return; }
          content.hidden = true;
          live.editor = editor;
          tab.editMode = true;
          actions.mode('返回预览', edit);
        } catch (err) { host.remove(); throw err; }
        finally { live.opening = false; }
      };
      actions.mode(data.truncated ? '文件过大，无法编辑' : tab.textDraft ? '继续编辑' : '编辑文本', data.truncated ? null : edit);
      if (tab.editMode && !data.truncated) edit().catch((err) => toast(err.message, { kind: 'error' }));
    } else if (data.kind !== 'unsupported') {
      actions.mode('在侧栏批注', () => window.FilePreview?.open(tab.path, { host: pane }));
    }

    switch (data.kind) {
      case 'image':
        content.appendChild(h('img.preview-image', { src: data.url, alt: data.name }));
        break;
      case 'audio':
      case 'video':
        content.appendChild(window.Features.createMediaPreview(data, { h, tr }));
        break;
      case 'pdf': {
        const host = h('div.panel-pdf-host');
        content.appendChild(host);
        if (!window.Features.pdfView) {
          host.appendChild(h('iframe.preview-frame', { src: data.url, title: data.name }));
          break;
        }
        window.Features.pdfView({ h, tr }).mount(host, {
          file: tab.path,
          read: (f) => api.preview.read(f)
        }).then((view) => {
          if (tab.pane !== pane || !tab.live) { view.destroy(); return; }
          tab.live.scrollTop = () => view.scrollTop();
          tab.live.view = view;
          tab.sleeping = false;
          if (tab.innerScroll) view.scrollTo(tab.innerScroll);
        }).catch(() => {
          host.replaceChildren(h('iframe.preview-frame', { src: data.url, title: data.name }));
        });
        break;
      }
      case 'html': {
        const frame = h('iframe.preview-frame.page', { sandbox: '', title: data.name });
        frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>
          body{font-family:"PingFang SC","Microsoft YaHei","Noto Sans SC","Noto Sans CJK SC","Segoe UI",sans-serif;font-size:14px;line-height:1.75;color:#1a1a1a;margin:0;padding:32px 36px;background:#fff}
          h1{font-size:22px;text-align:center}h2{font-size:18px}h3{font-size:16px}
          table{border-collapse:collapse;width:100%;margin:10px 0}td,th{border:1px solid #999;padding:4px 8px}
          img{max-width:100%}p{margin:0 0 8px}
        </style>${data.html}`;
        content.appendChild(frame);
        break;
      }
      case 'table': {
        const tabs = h('div.segmented.sheet-tabs');
        const tableBox = h('div.preview-table-wrap');
        const showSheet = (i) => {
          tabs.querySelectorAll('button').forEach((b, k) => b.classList.toggle('active', k === i));
          const sh = data.sheets[i];
          const [header, ...rows] = sh.rows;
          tableBox.innerHTML = `<table class="preview-table"><thead><tr>${(header || []).map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>${sh.totalRows > sh.rows.length ? tr("<div class=\"preview-note\">仅显示前 {0} 行，共 {1} 行</div>", [sh.rows.length, sh.totalRows]) : ''}`;
        };
        if (data.sheets.length > 1) {
          data.sheets.forEach((sh, i) => tabs.appendChild(h('button', { type: 'button', text: sh.name, onclick: () => showSheet(i) })));
          content.appendChild(tabs);
        }
        content.appendChild(tableBox);
        if (data.sheets.length) showSheet(0);
        break;
      }
      case 'slides':
        if (data.layout === 'v2' && window.Features.slideView) {
          const host = h('div.panel-slides-host');
          content.appendChild(host);
          const view = window.Features.slideView({ h, tr }).mount(host, data);
          tab.live.view = view;
          break;
        }
        data.slides.forEach((sl, i) => {
          const card = h('div.slide-card', { style: `animation-delay:${Math.min(i, 10) * 30}ms` });
          card.innerHTML = `<div class="slide-no">${i + 1}</div><div class="slide-face"><div class="slide-title">${esc(sl.title)}</div>${sl.lines.length ? `<ul>${sl.lines.slice(0, 8).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</div>${sl.notes ? tr("<div class=\"slide-notes\">讲稿：{0}</div>", [esc(sl.notes)]) : ''}`;
          content.appendChild(card);
        });
        break;
      case 'markdown':
        content.appendChild(h('div.md.preview-md', { 'data-preview-source': tab.path, html: window.Markdown.render(data.text) }));
        break;
      case 'text':
        content.appendChild(h('pre.preview-text', { 'data-preview-source': tab.path, text: data.text }));
        if (data.truncated) content.appendChild(h('div.preview-note', { text: tr('文件较大，只显示开头部分') }));
        break;
      default: {
        const box = h('div.panel-empty');
        box.appendChild(h('div.panel-empty-icon', { html: icon('file') }));
        box.appendChild(h('p', { text: tr('本文件不支持预览') }));
        box.appendChild(h('div.preview-meta', { text: `${data.name || basename(tab.path)}${data.size ? ` · ${formatSize(data.size)}` : ''}` }));
        box.appendChild(h('div.preview-path', { text: tab.path }));
        content.appendChild(box);
        break;
      }
    }
    tab.sleeping = false;
    if (tab.innerScroll && tab.pane) tab.pane.scrollTop = tab.scroll || 0;
  }

  // ---- Web annotations inside a browser tab --------------------------------

  /*
   * The browser toolbar's annotation button turns on annotation mode inside
   * the page (features/web-annot.js): clicking selects an element, dragging
   * draws a region box. The box follows the element it was drawn on and keeps
   * its note bubble visible after the note is added, so it can be moved,
   * resized and edited while the composer card above the input mirrors it.
   */
  const WEB_TIP_KEY = 'cocode:web-annot-tip-seen:v3';

  function installWebAnnot(view) {
    return window.WebAnnot ? window.WebAnnot.inject(view) : Promise.resolve(false);
  }

  function syncAnnotButton(tab) {
    const btn = tab && tab.live && tab.live.annotBtn;
    if (!btn) return;
    const ready = Boolean(tab.url && tab.live.ready && !tab.loadFailed);
    const active = Boolean(tab.annotMode) && ready;
    btn.disabled = !ready;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    const title = active ? tr('退出批注模式') : tr('网页批注');
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }

  // Re-arm annotation mode after a reload, a navigation or a tab switch. The
  // panel keeps tab.annotMode while the page may be a fresh document.
  async function applyAnnotMode(tab, view) {
    if (!tab || !view || !tab.annotMode) return;
    if (tab.live && tab.live.webview !== view) return;
    tab._annotSyncing = (tab._annotSyncing || 0) + 1;
    try {
      const ok = await installWebAnnot(view);
      if (!ok || !tab.annotMode || (tab.live && tab.live.webview !== view)) return;
      await view.executeJavaScript('window.__cocodeAnnot.setMode(true)', true);
    } catch (_) {
    } finally {
      tab._annotSyncing = Math.max(0, (tab._annotSyncing || 1) - 1);
    }
  }

  function clearWebBox(tab) {
    if (!tab) return;
    tab._annSigs = {};
    tab._annKey = '';
    tab.webAnns = [];
    if (tab._annTimers) {
      for (const t of Object.values(tab._annTimers)) clearTimeout(t);
      tab._annTimers = {};
    }
    if (!tab.live || !tab.live.webview) return;
    try {
      tab.live.webview.executeJavaScript('window.__cocodeAnnot && window.__cocodeAnnot.clear()').catch(() => {});
    } catch (_) {}
  }

  function removeWebBox(tab, id) {
    if (!tab) return;
    tab.webAnns = (tab.webAnns || []).filter((a) => a.id !== id);
    if (!tab.live || !tab.live.webview) return;
    try {
      tab.live.webview.executeJavaScript(`window.__cocodeAnnot && window.__cocodeAnnot.remove(${JSON.stringify(id)})`).catch(() => {});
    } catch (_) {}
  }

  function startWebWatch(tab, view) {
    const live = tab.live;
    if (!isOpen() || activeTab() !== tab || !tab.url || !live?.ready || live.watching) return;
    live.watching = true;
    const seq = (tab._watchSeq = (tab._watchSeq || 0) + 1);
    (async () => {
      const ok = await installWebAnnot(view);
      if (!ok || tab._watchSeq !== seq || tab.live?.webview !== view) return;
      if (Array.isArray(tab.webAnns) && tab.webAnns.length) {
        try {
          await view.executeJavaScript(`window.__cocodeAnnot.restore(${JSON.stringify(tab.webAnns)})`, true);
        } catch (_) {}
      }
      if (tab.annotMode) {
        tab._annotSyncing = (tab._annotSyncing || 0) + 1;
        try {
          await view.executeJavaScript('window.__cocodeAnnot.setMode(true)', true);
        } catch (_) {
        } finally {
          tab._annotSyncing = Math.max(0, (tab._annotSyncing || 1) - 1);
        }
      }
      let last = 0;
      while (tab._watchSeq === seq && tab.live === live && isOpen() && activeTab() === tab) {
        let state;
        try {
          state = await view.executeJavaScript(`window.__cocodeAnnot.nextChange(${last})`, true);
        } catch (_) {
          break;
        }
        if (tab._watchSeq !== seq || tab.live?.webview !== view || !state || typeof state.version !== 'number') break;
        last = state.version;
        syncWebAnnotations(tab, view, state);
      }
    })().catch(() => {}).finally(() => {
      if (tab._watchSeq === seq) live.watching = false;
    });
  }

  function syncWebAnnotations(tab, view, state) {
    const entries = Array.isArray(state && state.list) ? state.list : [];
    const epoch = state && state.epoch;
    // Escape inside the page leaves annotation mode: mirror that on the button.
    if (!tab._annotSyncing) {
      const mode = Boolean(state && state.mode);
      if (Boolean(tab.annotMode) !== mode) {
        tab.annotMode = mode;
        syncAnnotButton(tab);
      }
    }
    // A tombstoned or reloaded page starts empty; keep the composer entries
    // until restore has had its chance instead of reading that as a deletion.
    const stale = Boolean(epoch && tab._annEpoch && tab._annEpoch !== epoch &&
      Array.isArray(tab.webAnns) && tab.webAnns.length && !entries.length);
    const key = entries.map((e) => `${e.id}:${e.rev || 1}:${e.note || ''}:${e.kind || ''}`).join('|');
    if (!stale) {
      // A pure scroll only moves the viewport rectangle; the composer card and
      // its model-facing text are unchanged, so do not re-render them.
      if (key !== tab._annKey) {
        tab._annKey = key;
        if (window.App && typeof window.App.syncWebAnnotations === 'function') {
          window.App.syncWebAnnotations(tab.id, tab.url, entries);
        }
      }
      tab.webAnns = entries.filter((e) => e && String(e.note || '').trim()).map((e) => ({
        id: e.id, note: e.note, rev: e.rev || 1, rect: e.rect, page: e.page,
        kind: e.kind || 'region', element: e.element || null
      }));
    }
    if (epoch) tab._annEpoch = epoch;
    tab._annSigs = tab._annSigs || {};
    const alive = new Set();
    for (const item of entries) {
      if (!item || !item.id || !String(item.note || '').trim()) continue;
      alive.add(item.id);
      // Only a new box or a move/resize needs a new crop. Page scrolling changes
      // the viewport rectangle but not what the annotation points at.
      const sig = String(item.rev || 1);
      if (tab._annSigs[item.id] === sig) continue;
      tab._annSigs[item.id] = sig;
      scheduleWebCapture(tab, view, item.id);
    }
    for (const id of Object.keys(tab._annSigs)) if (!alive.has(id)) delete tab._annSigs[id];
  }

  function scheduleWebCapture(tab, view, id) {
    tab._annTimers = tab._annTimers || {};
    clearTimeout(tab._annTimers[id]);
    tab._annTimers[id] = setTimeout(() => {
      delete tab._annTimers[id];
      captureWebAnnotation(tab, view, id);
    }, 420);
  }

  async function captureWebAnnotation(tab, view, id) {
    if (!tab.live || tab.live.webview !== view) return;
    const seq = ((tab._annCapSeq || (tab._annCapSeq = {}))[id] || 0) + 1;
    tab._annCapSeq[id] = seq;
    if (window.App && typeof window.App.findAnnotation === 'function') {
      const ann = window.App.findAnnotation(id);
      if (!ann || !String(ann.note || '').trim()) return;
    }
    let rect;
    try {
      rect = await view.executeJavaScript(`window.__cocodeAnnot.previewRect(${JSON.stringify(id)})`, true);
    } catch (_) {
      return;
    }
    if (!rect) return;
    try {
      await view.executeJavaScript('window.__cocodeAnnot.captureMode(true)', true);
      const wr = view.getBoundingClientRect();
      const clip = tab.live.holder.getBoundingClientRect();
      const scale = tab.live.viewport.frame?.scale || 1;
      const left = Math.max(clip.left, wr.left + rect.x * scale);
      const top = Math.max(clip.top, wr.top + rect.y * scale);
      const area = {
        x: Math.round(left),
        y: Math.round(top),
        width: Math.round(Math.min(clip.right, wr.left + (rect.x + rect.width) * scale) - left),
        height: Math.round(Math.min(clip.bottom, wr.top + (rect.y + rect.height) * scale) - top)
      };
      if (area.width < 1 || area.height < 1) return;
      const shot = await api.preview.capture(area, {
        threadId: (window.App && window.App.activeThreadId && window.App.activeThreadId()) || '',
        file: tab.url,
        pad: 14
      });
      if (seq !== tab._annCapSeq[id]) return;
      if (window.App && typeof window.App.setAnnotationImage === 'function') {
        window.App.setAnnotationImage(id, shot.path);
      }
    } catch (err) {
      // The note still reaches the model as text; a crop is extra context.
      toast(tr('批注截图失败：{0}', [err.message]), { kind: 'warn' });
    } finally {
      try { await view.executeJavaScript('window.__cocodeAnnot && window.__cocodeAnnot.captureMode(false)', true); } catch (_) {}
    }
  }

  function maybeWebTip(pane, tab) {
    try {
      if (!/^(https?|file):/i.test(tab.url)) return;
    } catch (_) {
      return;
    }
    let seen = false;
    try { seen = localStorage.getItem(WEB_TIP_KEY) === '1'; } catch (_) {}
    if (seen || pane.querySelector('.web-annot-tip')) return;
    const tip = h('div.web-annot-tip', null,
      h('div.web-annot-tip-title', { text: tr('网页批注') }),
      h('div.web-annot-tip-text', { text: tr('点击浏览器工具栏的批注图标进入批注模式，点击页面元素或拖动框选区域；在框里写下要求，截图和网址会一起发给 AI。') }),
      h('button.web-annot-tip-ok', {
        type: 'button',
        text: tr('知道了'),
        onclick: () => hideTip()
      }));
    const hideTip = () => {
      try { localStorage.setItem(WEB_TIP_KEY, '1'); } catch (_) {}
      tip.remove();
    };
    pane.appendChild(tip);
    requestAnimationFrame(() => tip.classList.add('show'));
    setTimeout(() => { if (tip.isConnected) hideTip(); }, 12000);
  }

  // ---- Browser tab ----------------------------------------------------------

  // Recent sites are shown as one tile per site, so the list is keyed by the
  // displayed host rather than the full URL: two pages of the same site keep
  // only the most recent entry.
  function recentSites() {
    try {
      const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      if (!Array.isArray(saved)) return [];
      const seen = new Set();
      const sites = [];
      for (const url of saved) {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || isLocalPreviewUrl(url)) continue;
        const key = hostOf(url);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        sites.push(url);
        if (sites.length >= 8) break;
      }
      return sites;
    } catch (_) { return []; }
  }

  function rememberSite(url) {
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
      if (parsed.hostname.endsWith('.localhost')) return;
      const key = hostOf(parsed.href);
      const others = recentSites().filter((item) => hostOf(item) !== key);
      localStorage.setItem(RECENT_KEY, JSON.stringify([parsed.href, ...others].slice(0, 8)));
    } catch (_) {}
  }

  // cua.default (Cua Driver 0.73.7, MIT). Match the native overlay's
  // session_fill_rgba so the same conversation keeps its pointer colour.
  function cursorColor(id) {
    if (!id || id === 'default') return '#5ec0e8';
    const palette = ['#b284ff', '#f784aa', '#60daae', '#f4b242', '#4ccce0', '#dd71ec', '#e85262', '#b8dc36', '#507eec'];
    const suffix = id.split(/[-_.]/).pop();
    if (/^\d+$/.test(suffix) && Number(suffix) > 0) return palette[(Number(suffix) - 1) % palette.length];
    if (/^[a-z]$/i.test(suffix)) return palette[(suffix.toLowerCase().charCodeAt(0) - 97) % palette.length];
    let hash = 2166136261;
    for (const c of id) hash = Math.imul(hash ^ c.codePointAt(0), 16777619) >>> 0;
    return palette[hash % palette.length];
  }

  const VIEW_ICONS = {
    size: '<svg viewBox="0 0 24 24"><path d="M4 9V5a1 1 0 0 1 1-1h4M20 15v4a1 1 0 0 1-1 1h-4M8 12h8M12 8v8"/></svg>',
    collapse: '<svg viewBox="0 0 24 24"><path d="M10 4v6H4M14 20v-6h6M10 10 4 4M14 14l6 6"/></svg>',
    cursor: `<svg viewBox="0 0 128 128" width="42" height="42" stroke-linejoin="round" stroke-linecap="round">
      <path class="cursor-rays" d="M35 20l-1-9M27 25l-8-6M25 34H15" fill="none" stroke="currentColor" stroke-width="5"/>
      <path transform="rotate(20 55 30)" d="M55 30C48 28 42 33 43 41L64 98C67 106 73 106 77 99L86 79C88 75 91 72 95 70L108 63C115 59 114 53 107 50Z"
        fill="currentColor" stroke="white" stroke-width="5"/>
    </svg>`
  };

  function renderUrlPane(tab, pane) {
    if (tab.live) return;
    pane.innerHTML = '';
    pane.classList.add('browser-pane');
    const bar = h('div.browser-bar');
    const back = h('button.mini-btn', { type: 'button', title: tr('后退'), html: icon('chevronRight', 'flip') });
    const fwd = h('button.mini-btn', { type: 'button', title: tr('前进'), html: icon('chevronRight') });
    const reload = h('button.mini-btn', { type: 'button', title: tr('刷新'), html: icon('refresh') });
    const addr = h('input.browser-addr', { type: 'text', value: tab.url, spellcheck: false, placeholder: tr('搜索或输入网址') });
    const annotBtn = h('button.mini-btn.browser-annot', {
      type: 'button', title: tr('网页批注'), 'aria-label': tr('网页批注'),
      'aria-pressed': 'false', html: icon('edit'), disabled: true
    });
    const mobile = h('button.mini-btn', { type: 'button', title: tr('请求移动端网页'), html: icon('phone') });
    const inspect = h('button.mini-btn.browser-inspect', { type: 'button', title: tr('网页开发者工具'), 'aria-label': tr('网页开发者工具'), html: icon('terminal'), disabled: true });
    const ext = h('button.mini-btn', { type: 'button', title: tr('用默认浏览器打开'), html: icon('globe') });
    const sizeBtn = h('button.mini-btn.browser-size', { type: 'button', title: tr('缩放与网页比例'), 'aria-label': tr('缩放与网页比例'), 'aria-expanded': 'false', html: VIEW_ICONS.size });
    const detach = h('button.mini-btn.browser-detach', { type: 'button', title: tr('在独立窗口打开'), 'aria-label': tr('在独立窗口打开'), html: icon('windows'), onclick: () => openBrowserWindow(tab) });
    const collapse = h('button.mini-btn.browser-collapse', { type: 'button', title: tr('退出放大'), 'aria-label': tr('退出放大'), html: VIEW_ICONS.collapse, onclick: () => toggleExpanded(tab) });
    const holder = h('div.panel-webview-holder');

    const view = document.createElement('webview');
    view.className = 'browser-view';
    guardAgentFocus(view);
    // Electron otherwise blocks target=_blank and window.open before the
    // main-process handler can turn them into conversation-local tabs.
    view.setAttribute('allowpopups', '');
    view.setAttribute('partition', tab.localPreview ? 'cocode-local-preview' : 'persist:cocode-browser');
    if (tab.mobile) view.setAttribute('useragent', MOBILE_UA);
    view.setAttribute('src', tab.url || 'about:blank');
    // The phone shell is inert in desktop mode and becomes the metal bezel
    // around the guest in mobile mode; the inner screen owns the black edge.
    ensurePhoneClip();
    const phone = h('div.browser-phone');
    const phoneBody = h('div.browser-phone-body');
    const phoneScreen = h('div.browser-phone-screen');
    const phoneViewport = h('div.browser-phone-viewport');
    phoneViewport.append(view);
    phoneScreen.appendChild(phoneViewport);
    phoneBody.appendChild(phoneScreen);
    phone.appendChild(phoneBody);
    holder.appendChild(phone);
    const viewport = window.BrowserViewport.create({
      h, tr, holder, view,
      fixedView: () => isAgentTab(tab) ? AGENT_VIEW : null,
      suspended: () => (!tab.url || Boolean(tab.mobile)) && !isAgentTab(tab),
      forceFit: () => Boolean(tab.capturing) || !pageHosts.get(tab.id)?.host.classList.contains('on-stage'),
      onLayout: () => placeCursor(tab.live),
      report: (payload) => {
        const guestId = guestIdOf(tab);
        if (!guestId || !api.browserAgent?.viewport) return false;
        return api.browserAgent.viewport({ guestId, ...payload });
      }
    });
    const cursor = h('div.browser-agent-cursor', { 'aria-hidden': 'true', html: VIEW_ICONS.cursor });
    const activity = h('div.browser-activity', { role: 'status' }, h('i'), h('span'));
    holder.append(cursor);
    bar.append(back, fwd, reload, addr, viewport.bar, annotBtn, mobile, inspect, ext, sizeBtn, detach, collapse);
    pane.append(bar, holder, activity);
    tab.live = { webview: view, history: [tab.url], index: 0, ready: false, annotBtn, holder, viewport, cursor, activity };
    if (expandedId === tab.id) viewport.use('expanded');
    sizeBtn.addEventListener('click', () => {
      const shown = bar.classList.toggle('show-view');
      sizeBtn.classList.toggle('active', shown);
      sizeBtn.setAttribute('aria-expanded', String(shown));
      viewport.layout();
    });
    tab.sleeping = false;

    const start = h('div.browser-start');
    const startInput = h('input.browser-start-input', { type: 'text', placeholder: tr('搜索 Bing'), 'aria-label': tr('搜索 Bing'), spellcheck: false });
    if (!tab.url) {
      startInput.value = tab.startDraft || '';
      addr.value = tab.addressDraft || '';
      tab.startDraft = tab.addressDraft = '';
    }
    const recent = h('div.browser-recent');
    start.append(h('div.browser-start-mark', { text: 'CoCode' }),
      h('div.browser-start-title', { text: tr('新标签页') }), startInput,
      h('div.browser-recent-title', { text: tr('最近访问') }), recent);
    holder.appendChild(start);
    const renderRecent = () => {
      recent.innerHTML = '';
      for (const url of recentSites()) {
        const host = hostOf(url);
        const item = h('button.browser-recent-item', { type: 'button', title: url, 'aria-label': url },
          h('span.browser-recent-icon', { text: host.charAt(0).toUpperCase() }),
          h('span.browser-recent-label', { text: host }));
        item.addEventListener('click', () => go(url));
        recent.appendChild(item);
      }
      if (!recent.children.length) recent.appendChild(h('div.browser-recent-empty', { text: tr('访问过的网站会显示在这里') }));
    };
    tab.live.refreshRecent = renderRecent;
    const showStart = () => {
      const empty = !tab.url;
      start.hidden = !empty;
      phone.hidden = empty;
      view.hidden = empty;
      ext.hidden = isLocalPreviewUrl(tab.url);
      ext.disabled = empty;
      inspect.disabled = empty || !tab.live?.ready;
      sizeBtn.disabled = empty;
      viewport.layout();
      updateExpandButton();
      if (empty) renderRecent();
      syncAnnotButton(tab);
    };
    // Once the guest is ready its own navigation history is authoritative:
    // redirects and in-page jumps make a hand-maintained list loop on back.
    const syncNav = () => {
      const live = tab.live;
      if (!live) return;
      if (live.ready && typeof live.webview?.canGoBack === 'function') {
        try {
          back.disabled = !live.webview.canGoBack();
          fwd.disabled = !live.webview.canGoForward();
          return;
        } catch (_) {}
      }
      back.disabled = live.index <= 0;
      fwd.disabled = live.index >= live.history.length - 1;
    };
    const go = (raw) => {
      const url = resolveAddress(raw);
      if (!url) {
        toast(tr('请输入有效的网址'), { kind: 'error' });
        return;
      }
      if (isLocalPreviewUrl(url) !== tab.localPreview) {
        openBrowser(url);
        return;
      }
      tab.url = url;
      tab.title = hostOf(url);
      addr.value = url;
      const wasReady = tab.live.ready;
      // The previous page (including about:blank) is still ready until the
      // navigation commits. Don't enable annotation on the departing document.
      tab.live.ready = false;
      showStart();
      if (tab.mobile) {
        try { view.setUserAgent(MOBILE_UA); } catch (_) {}
      }
      if (wasReady && typeof view.loadURL === 'function') {
        try {
          const pending = view.loadURL(url);
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch (_) { view.setAttribute('src', url); }
      } else {
        view.setAttribute('src', url);
        // Before the guest is ready, a local list is the only fallback.
        tab.live.history = tab.live.history.slice(0, tab.live.index + 1);
        tab.live.history.push(url);
        tab.live.index = tab.live.history.length - 1;
      }
      syncNav();
      renderTabStrip();
    };
    back.addEventListener('click', () => {
      const live = tab.live;
      if (!live) return;
      if (live.ready && typeof view.canGoBack === 'function') {
        try { if (view.canGoBack()) view.goBack(); } catch (_) {}
        return;
      }
      if (live.index <= 0) return;
      live.index -= 1;
      tab.url = live.history[live.index];
      addr.value = tab.url;
      tab.title = tab.url ? hostOf(tab.url) : tr('新标签页');
      showStart();
      view.setAttribute('src', tab.url || 'about:blank');
      syncNav();
      renderTabStrip();
    });
    fwd.addEventListener('click', () => {
      const live = tab.live;
      if (!live) return;
      if (live.ready && typeof view.canGoForward === 'function') {
        try { if (view.canGoForward()) view.goForward(); } catch (_) {}
        return;
      }
      if (live.index >= live.history.length - 1) return;
      live.index += 1;
      tab.url = live.history[live.index];
      addr.value = tab.url;
      tab.title = tab.url ? hostOf(tab.url) : tr('新标签页');
      showStart();
      view.setAttribute('src', tab.url || 'about:blank');
      syncNav();
      renderTabStrip();
    });
    reload.addEventListener('click', () => { if (tab.url) try { view.reload(); } catch (_) {} });
    ext.addEventListener('click', () => { if (tab.url && !isLocalPreviewUrl(tab.url)) api.openExternal(tab.url); });
    annotBtn.addEventListener('click', async () => {
      if (!tab.url || !tab.live || !tab.live.ready || tab.loadFailed) return;
      const next = !tab.annotMode;
      const seq = (tab._annotSeq = (tab._annotSeq || 0) + 1);
      tab.annotMode = next;
      syncAnnotButton(tab);
      tab._annotSyncing = (tab._annotSyncing || 0) + 1;
      try {
        const ok = await installWebAnnot(view);
        if (tab._annotSeq !== seq || tab.live?.webview !== view) return;
        if (!ok) {
          tab.annotMode = false;
          syncAnnotButton(tab);
          return;
        }
        await view.executeJavaScript(`window.__cocodeAnnot.setMode(${JSON.stringify(next)})`, true);
      } catch (_) {
        if (tab._annotSeq === seq && tab.annotMode === next) {
          tab.annotMode = false;
          syncAnnotButton(tab);
        }
      } finally {
        tab._annotSyncing--;
      }
    });
    inspect.addEventListener('click', async () => {
      try { await api.inspectBrowser(view.getWebContentsId()); }
      catch (err) { toast(err.message, { kind: 'error' }); }
    });

    // Phone preview is an explicit, per-tab developer mode. Switch the UA
    // before reloading so the server can return its mobile layout.
    const applyMode = () => {
      pane.classList.toggle('mobile-mode', Boolean(tab.mobile) && !isAgentTab(tab));
      mobile.classList.toggle('active', Boolean(tab.mobile));
      mobile.title = tab.mobile ? tr('请求桌面网页') : tr('请求移动端网页');
      mobile.setAttribute('aria-pressed', tab.mobile ? 'true' : 'false');
      viewport.layout();
    };
    mobile.addEventListener('click', async () => {
      const enabled = tab.mobile = !tab.mobile;
      applyMode();
      if (!tab.live?.ready) return;
      try {
        tab.innerScroll = Number(await view.executeJavaScript('window.scrollY').catch(() => 0)) || 0;
        if (tab.live?.webview !== view || tab.mobile !== enabled) return;
        const ua = view.getUserAgent();
        if (enabled && ua && ua !== MOBILE_UA) tab.desktopUA = ua;
        const desiredUA = enabled ? MOBILE_UA : (tab.desktopUA || navigator.userAgent);
        if (ua !== desiredUA) {
          view.setUserAgent(desiredUA);
          if (tab.url) view.reload();
        }
      } catch (_) {}
    });
    view.addEventListener('dom-ready', () => {
      if (tab.live?.webview !== view) return;
      if (tab.url && view.getURL() === 'about:blank') return;
      tab.live.ready = true;
      tab.loadFailed = false;
      syncNav();
      syncAnnotButton(tab);
      applyAnnotMode(tab, view);
      // Queue the override before announcing a guest to the agent.
      viewport.invalidate();
      applyMode();
      showStart();
      if ((tab.agent || tab.agentBound) && tab.threadId) {
        let guestId = 0;
        try { guestId = view.getWebContentsId(); } catch (_) {}
        if (guestId) {
          api.browserAgent?.ready?.({
            threadId: tab.threadId,
            tabId: tab.id,
            requestId: tab.requestId,
            guestId,
            url: view.getURL() || tab.url,
            title: view.getTitle() || tab.title
          }).catch(() => {});
        }
      }
      reportAgentState(tab);
      reportAgentTabsNow();
      try {
        const desktopUA = tab.desktopUA || navigator.userAgent;
        const ua = view.getUserAgent();
        if (!tab.mobile && ua !== MOBILE_UA) tab.desktopUA = ua || desktopUA;
        const desiredUA = tab.mobile ? MOBILE_UA : (tab.desktopUA || desktopUA);
        if (ua !== desiredUA) {
          view.setUserAgent(desiredUA);
          if (tab.url) view.reload();
        }
      } catch (_) {}
    });
    applyMode();
    const bindAddress = (input) => {
      let enterArmed = false;
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        enterArmed = !e.isComposing && e.keyCode !== 229;
        if (!enterArmed) return;
        e.preventDefault();
      });
      input.addEventListener('keyup', (e) => {
        if (e.key !== 'Enter' || !enterArmed || e.isComposing || e.keyCode === 229) return;
        enterArmed = false;
        const value = input.value;
        input.blur();
        const live = tab.live;
        live.navigating = true;
        setTimeout(() => {
          live.navigating = false;
          if (tab.live === live) go(value);
        }, 0);
      });
    };
    bindAddress(addr);
    bindAddress(startInput);

    view.addEventListener('did-navigate', (e) => {
      if (tab.live?.webview !== view) return;
      tab._watchSeq = (tab._watchSeq || 0) + 1;
      tab.live.watching = false;
      tab.live.ready = false;
      if (e.url === 'about:blank') return;
      const changedUrl = tab.url !== e.url;
      tab.url = e.url;
      // A different document cannot own the boxes of the previous one; a
      // reload of the same URL can, and the watcher restores them.
      if (changedUrl) {
        tab.webAnns = [];
        tab._annEpoch = null;
        tab._annSigs = {};
        tab._annKey = '';
      }
      tab.title = hostOf(e.url);
      tab.loadFailed = false;
      if (document.activeElement !== addr) addr.value = e.url;
      rememberSite(e.url);
      showStart();
      syncNav();
      if (isOpen() && state.threads.get(keyNow())?.tabs.includes(tab)) renderTabStrip();
      else scheduleTabsReport();
      reportAgentState(tab);
    });
    view.addEventListener('did-navigate-in-page', (e) => {
      if (!e.isMainFrame || tab.live?.webview !== view) return;
      tab.url = e.url;
      tab.live.ready = true;
      if (document.activeElement !== addr) addr.value = e.url;
      rememberSite(e.url);
      syncAnnotButton(tab);
      syncNav();
      reportAgentState(tab);
      scheduleTabsReport();
    });
    view.addEventListener('page-title-updated', (e) => {
      if (tab.live?.webview !== view || !tab.url) return;
      const title = String(e.title || '').trim();
      if (!title) return;
      const next = title.length > 60 ? `${title.slice(0, 60)}…` : title;
      if (next === tab.title) return;
      tab.title = next;
      if (isOpen() && state.threads.get(keyNow())?.tabs.includes(tab)) renderTabStrip();
      else scheduleTabsReport();
      reportAgentState(tab);
    });
    view.addEventListener('did-fail-load', (e) => {
      if (!e.isMainFrame || e.errorCode === -3) return;
      if (tab.live?.webview !== view) return;
      tab.loadFailed = true;
      tab.annotMode = false;
      syncAnnotButton(tab);
    });
    view.addEventListener('did-finish-load', () => {
      if (tab.live?.webview !== view) return;
      if (!tab.url) return;
      tab.loadFailed = false;
      syncNav();
      syncAnnotButton(tab);
      if (tab.innerScroll) {
        view.executeJavaScript(`window.scrollTo(0, ${Number(tab.innerScroll) || 0})`).catch(() => {});
      }
      applyAnnotMode(tab, view);
      startWebWatch(tab, view);
      maybeWebTip(pane, tab);
    });
    showStart();
    syncNav();
  }

  // ---- Diff -----------------------------------------------------------------

  function renderDiffPane(tab, pane) {
    pane.innerHTML = '';
    const view = state.view;
    let turn = tab.turn && tab.turn.diff ? tab.turn : null;
    if (!turn && view) {
      for (let i = view.turns.length - 1; i >= 0; i--) if (view.turns[i].diff) { turn = view.turns[i]; break; }
    }
    if (!turn) {
      pane.appendChild(h('div.panel-empty', null, h('div.panel-empty-icon', { html: icon('edit') }), h('p', { text: tr('本会话还没有文件改动记录。') })));
      return;
    }
    for (const f of splitDiffByFile(turn.diff)) {
      const st = diffStats(f.diff);
      const sec = h('details.diff-file', { open: true });
      sec.appendChild(h('summary', { html: `<span class="diff-file-path">${esc(f.path)}</span><span class="diff-add">+${st.add}</span><span class="diff-del">-${st.del}</span>` }));
      sec.appendChild(h('div', { html: renderDiff(f.diff) }));
      pane.appendChild(sec);
    }
  }

  // ---- Public API -----------------------------------------------------------

  function show() {
    state.wantOpen = true;
    persistOpen(true);
    window.UI.showView(panel());
    if (window.Splitter) window.Splitter.apply();
    updateToggleButton();
    renderTabStrip(true);
    revealActiveTab();
    renderBody();
    const tab = activeTab();
    if (tab?.pane && !tab.pane.classList.contains('fp-embedded-host')) tab.pane.scrollTop = tab.scroll || 0;
    enforceBudget();
    schedulePageSync();
  }

  function close() {
    captureScroll(activeTab());
    for (const ts of state.threads.values()) for (const tab of ts.tabs) sleepTab(tab);
    window.UI.hideAnimated(panel());
    state.wantOpen = false;
    persistOpen(false);
    updateToggleButton();
    schedulePageSync();
  }

  function toggle() {
    if (isOpen()) close();
    else show();
  }

  function openOutputs(view, previewPath, returnTabId) {
    if (view) {
      state.view = view;
      state.threadId = view.id;
    }
    const ts = threadState();
    const prev = activeTab();
    const outputs = ensureTab(ts, 'outputs');
    const existed = previewPath && findTab(ts, 'file', previewPath);
    const target = previewPath ? openFileTab(previewPath) : outputs;
    if (previewPath) target.returnTabId = returnTabId;
    if (prev && prev.id !== target.id) captureScroll(prev);
    ts.active = target.id;
    target.lastActive = Date.now();
    show();
    if (previewPath && !existed) animateNewTab(target);
  }

  function openProjectFiles(project) {
    const ts = threadState();
    const prev = activeTab();
    let tab = ts.tabs.find((item) => item.kind === 'project');
    if (!tab) tab = makeTab(ts, { kind: 'project', title: tr('项目文件') });
    if (tab.project?.info.id !== project.id) tab.project = { info: project, parts: [], rows: null };
    else tab.project.info = project;
    if (prev && prev.id !== tab.id) captureScroll(prev);
    ts.active = tab.id;
    tab.lastActive = Date.now();
    show();
  }

  function openSideChat({ sideChatId, title } = {}) {
    if (!sideChatId) return null;
    const ts = threadState();
    const prev = activeTab();
    let tab = ts.tabs.find((item) => item.kind === 'side' && item.sideChatId === sideChatId);
    const created = !tab;
    if (!tab) {
      const count = ts.tabs.filter((item) => item.kind === 'side').length + 1;
      const base = title || tr('侧边聊天');
      tab = makeTab(ts, { kind: 'side', title: count > 1 ? `${base} ${count}` : base, sideChatId });
    }
    if (prev && prev.id !== tab.id) captureScroll(prev);
    ts.active = tab.id;
    tab.lastActive = Date.now();
    show();
    if (created) animateNewTab(tab);
    return tab;
  }

  function openDiff(view, turn) {
    state.view = view;
    state.threadId = view ? view.id : null;
    const ts = threadState();
    const prev = activeTab();
    const tab = ensureTab(ts, 'diff');
    if (prev && prev.id !== tab.id) captureScroll(prev);
    tab.turn = turn;
    tab.title = tr('改动');
    ts.active = tab.id;
    tab.lastActive = Date.now();
    show();
  }

  function openBrowser(url, forceNew = false) {
    const ts = threadState();
    const prev = activeTab();
    const previousTabs = new Set(ts.tabs);
    const tab = openUrlTab(String(url || ''), forceNew);
    if (!tab) {
      toast(tr('请输入有效的网址'), { kind: 'error' });
      return;
    }
    if (prev && prev.id !== tab.id) captureScroll(prev);
    ts.active = tab.id;
    tab.lastActive = Date.now();
    show();
    if (!previousTabs.has(tab)) animateNewTab(tab);
  }

  function openBrowserForThread(key, url, forceNew = false) {
    if (key === keyNow()) return openBrowser(url, forceNew);
    const ts = state.threads.get(key);
    if (!ts) return;
    const tab = openUrlTab(url, forceNew, ts);
    if (tab) { ts.active = tab.id; enforceBudget(); }
  }

  /**
   * The agent asked for an in-app tab. It is created (or reused) without
   * bringing the panel forward, so the user does not lose their place; the
   * <webview> is built even while the panel is folded, which is what lets the
   * agent keep working and the user open the panel later to watch.
   */
  function guestIdOf(tab) {
    try { return Number(tab.live?.webview?.getWebContentsId()) || 0; } catch (_) { return 0; }
  }

  // Every URL tab (the user's and the agent's) is reported with its guest id.
  // This is what lets the agent read or switch a tab the user opened by hand.
  let tabsReportTimer = 0;
  function reportAgentTabsNow() {
    clearTimeout(tabsReportTimer);
    tabsReportTimer = 0;
    if (!api.browserAgent?.tabs) return;
    for (const [key, ts] of state.threads) {
      if (typeof key !== 'string' || !key) continue;
      const prev = ts.lastTabsReport;
      if (!prev && !ts.tabs.some((tab) => tab.kind === 'url')) continue;
      const tabs = ts.tabs.filter((t) => t.kind === 'url').map((t) => ({
        tabId: t.id, guestId: guestIdOf(t), url: t.url, title: t.title, agent: Boolean(t.agent)
      }));
      if (prev && prev.activeTabId === ts.active && prev.tabs.length === tabs.length && tabs.every((tab, i) => {
        const old = prev.tabs[i];
        return tab.tabId === old.tabId && tab.guestId === old.guestId && tab.url === old.url &&
          tab.title === old.title && tab.agent === old.agent;
      })) continue;
      const report = { threadId: key, activeTabId: ts.active, tabs };
      ts.lastTabsReport = report;
      api.browserAgent.tabs(report).then((ok) => {
        if (ts.lastTabsReport === report && (ok === false || !tabs.length)) ts.lastTabsReport = null;
      }).catch(() => { if (ts.lastTabsReport === report) ts.lastTabsReport = null; });
    }
  }
  function scheduleTabsReport() {
    clearTimeout(tabsReportTimer);
    tabsReportTimer = setTimeout(reportAgentTabsNow, 120);
  }

  // Keep only the tab the agent is using live: otherwise every user tab it
  // ever touched would pin a renderer process.
  function releaseAgentBounds(ts, keep) {
    for (const t of ts.tabs) {
      if (t !== keep && t.agentBound && !t.agent) t.keepAlive = false;
    }
  }

  // The thread's agent work ended: a user tab it borrowed goes back to being a
  // normal user tab, and its renderer is no longer pinned. AI tabs (tab.agent)
  // are left untouched; the main process owns their lifecycle.
  function releaseThreadBounds(threadId) {
    clearTimeout(releaseTimers.get(threadId));
    releaseTimers.delete(threadId);
    const ts = state.threads.get(threadId);
    if (!ts) return;
    let changed = false;
    for (const tab of ts.tabs) {
      if (!tab.agentBound || tab.agent) continue;
      tab.agentBound = false;
      tab.keepAlive = false;
      changed = true;
      if (!isOpen()) sleepTab(tab);
    }
    if (!changed) return;
    if (isOpen() && state.threadId === threadId) renderBody();
    else renderTabStrip();
    enforceBudget();
    schedulePageSync();
  }

  // Between two tool calls the model is thinking, not finished. Giving the tab
  // back after every call reflowed (or unloaded) the page under the AI's refs.
  // The turn's end releases it; this is only the fallback for a lost event.
  const RELEASE_IDLE = 3 * 60 * 1000;
  const releaseTimers = new Map();
  function holdThreadBounds(threadId, busy) {
    clearTimeout(releaseTimers.get(threadId));
    if (busy) releaseTimers.delete(threadId);
    else releaseTimers.set(threadId, setTimeout(() => releaseThreadBounds(threadId), RELEASE_IDLE));
  }

  function typingTarget(el = document.activeElement) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase();
      return !['button', 'submit', 'checkbox', 'radio', 'file', 'range', 'color', 'date', 'time'].includes(type);
    }
    return Boolean(el.isContentEditable);
  }

  // ---- Agent focus guard ----------------------------------------------------
  // A new <webview> may take the window's keyboard focus. When the agent is
  // working while the user types, put the caret back where it was: the agent
  // drives the page through JS/CDP and never needs the host's focus.
  let agentBusy = 0;
  let legacyAgentBusy = 0;
  const agentBusyThreads = new Map(); // threadId -> busy (main sends the aggregate state)
  let lastUserFocus = null;
  const INPUT_PAUSE = 1200;
  let quietAfter = 0;
  let composing = null;

  // Report only a delay to the browser agent. Focus alone can last hours,
  // while a pause to pick an IME candidate is still part of the same edit.
  function browserInputDelay() {
    if (composing?.isConnected && composing === document.activeElement) return INPUT_PAUSE;
    return Math.max(0, Math.ceil(quietAfter - performance.now()));
  }
  function noteEditing(e) {
    if (!typingTarget(e.target)) return;
    quietAfter = performance.now() + INPUT_PAUSE;
    if (e.type === 'compositionstart' || e.isComposing) composing = e.target;
    if (e.type === 'compositionend' || e.type === 'focusout') composing = null;
  }
  for (const type of ['keydown', 'beforeinput', 'input', 'compositionstart', 'compositionend']) {
    document.addEventListener(type, noteEditing, true);
  }
  document.addEventListener('focusout', (e) => {
    if (e.target === composing) noteEditing(e);
  }, true);
  function updateAgentBusy() {
    let total = legacyAgentBusy;
    for (const n of agentBusyThreads.values()) total += n;
    agentBusy = total;
  }
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    // A page may have been focused by the AI's own click. When it was the user,
    // the main process says so (browserAgentUserInput).
    if (!el || el.tagName === 'WEBVIEW') return;
    if (el !== lastUserFocus) noteEditing(e);
    lastUserFocus = typingTarget(el) ? el : null;
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (e.target !== lastUserFocus) lastUserFocus = null;
  }, true);
  function restoreUserFocus() {
    const el = lastUserFocus;
    const current = document.activeElement;
    if (current?.tagName !== 'WEBVIEW') return false;
    if (!el || !el.isConnected || !typingTarget(el)) return false;
    // Text controls retain the *latest* selection on blur. Replaying the
    // selection from focusin rewinds every edit made since the field opened.
    el.focus({ preventScroll: true });
    return true;
  }

  function guardAgentFocus(view) {
    view.addEventListener('focus', () => {
      if (!agentBusy) return;
      setTimeout(() => { if (agentBusy) restoreUserFocus(); }, 20);
    });
  }

  // While the panel only shows the outputs list, a start page or another AI
  // page, the AI's page may take the stage. A page or file the user is reading
  // stays where it is.
  function followsAgent(ts) {
    const tab = ts.tabs.find((t) => t.id === ts.active);
    if (tab?.pane?.contains(document.activeElement) && typingTarget()) return false;
    return !isOpen() || !tab || tab.kind === 'outputs' || (tab.kind === 'url' && (tab.agent || !tab.url));
  }

  /**
   * The agent asked for an in-app tab. It is created (or reused) without
   * bringing the panel forward, so the user does not lose their place; the
   * <webview> is built even while the panel is folded, which is what lets the
   * agent keep working and the user open the panel later to watch.
   */
  function openAgentTab({ threadId, url, requestId, newTab, tabId }) {
    if (!threadId) return;
    const clean = browserUrl(url);
    if (clean === null) return;
    const ts = threadState(threadId);
    let tab = null;
    if (tabId) {
      tab = ts.tabs.find((t) => t.id === tabId && t.kind === 'url') || null;
      if (tab) {
        tab.agentBound = true;
        tab.threadId = threadId;
        tab.requestId = requestId;
        tab.sleeping = false;
        const pane = paneFor(tab);
        pane.hidden = false;
        if (clean && tab.url !== clean) {
          tab.url = clean;
          tab.title = hostOf(clean);
          const live = tab.live && tab.live.webview;
          if (live) {
            try { live.setAttribute('src', clean); } catch (_) {}
            if (tab.live) { tab.live.history = [clean]; tab.live.index = 0; }
          } else {
            const pane = paneFor(tab);
            pane.hidden = false;
            renderUrlPane(tab, pane);
          }
        } else if (!tab.live) {
          const pane = paneFor(tab);
          pane.hidden = false;
          renderUrlPane(tab, pane);
        }
      }
    }
    // Reuse only an AI tab: a page the user opened stays theirs, and closing
    // the agent's tab later must not close the user's.
    if (!tab && !newTab) tab = ts.tabs.find((t) => t.kind === 'url' && t.url === clean && t.agent) || null;
    if (!tab) tab = openUrlTab(clean, true, ts, { agent: true, threadId });
    if (!tab) return;
    if (!tabId) tab.agent = true;
    releaseAgentBounds(ts, tab);
    tab.keepAlive = true;
    tab.threadId = threadId;
    tab.requestId = requestId;
    tab.sleeping = false;
    tab.lastActive = Date.now();
    if (!tab.live) {
      const pane = paneFor(tab);
      pane.hidden = false;
      renderUrlPane(tab, pane);
    }
    // A folded panel remembers the page too, so opening it shows the work.
    if (followsAgent(ts)) ts.active = tab.id;
    if (state.threadId === threadId) {
      renderTabStrip(isOpen());
      revealActiveTab();
      if (isOpen()) renderBody();
    }
    // A reused tab may already be loaded; dom-ready will not fire again.
    try {
      const view = tab.live && tab.live.webview;
      const guestId = tab.live?.ready && view && view.getWebContentsId();
      if (guestId) {
        api.browserAgent?.ready?.({
          threadId, tabId: tab.id, requestId, guestId, url: tab.url, title: tab.title
        }).catch(() => {});
      }
    } catch (_) {}
    schedulePageSync();
    reportAgentTabsNow();
  }

  function reportAgentState(tab) {
    if (!tab || (!tab.agent && !tab.agentBound) || !tab.threadId) return;
    if (tab._agentStateTimer) return;
    tab._agentStateTimer = setTimeout(() => {
      tab._agentStateTimer = null;
      const view = tab.live && tab.live.webview;
      if (!view) return;
      let url = tab.url;
      let title = tab.title;
      try { url = view.getURL() || url; title = view.getTitle() || title; } catch (_) {}
      api.browserAgent?.state?.({ threadId: tab.threadId, tabId: tab.id, url, title }).catch(() => {});
    }, 180);
  }

  async function openFileInBrowser(path) {
    const key = keyNow();
    const url = await api.outputs.browserPreview(path);
    return openBrowserForThread(key, url);
  }

  function refresh(view) {
    if (!isOpen() || state.view !== view) return;
    const tab = activeTab();
    if (tab && tab.kind === 'outputs') renderBody();
  }

  function follow(view, { threadId = view?.id || null, freshDraft = false, claimDraft = false } = {}) {
    const previousKey = keyNow();
    const previous = state.threads.get(previousKey);
    if (previous && (state.threadId !== threadId || freshDraft)) {
      captureScroll(previous.tabs.find((tab) => tab.id === previous.active));
      const [only] = previous.tabs;
      if (previous.tabs.length === 1 && only.kind === 'outputs' && !only.scroll && !previous.lastTabsReport) {
        sleepTab(only);
        state.threads.delete(previousKey);
      }
    }
    if (claimDraft && threadId && state.threads.has(draftKey) && !state.threads.has(threadId)) {
      state.threads.set(threadId, state.threads.get(draftKey));
      state.threads.delete(draftKey);
    }
    if (freshDraft || claimDraft) {
      const stale = state.threads.get(draftKey);
      if (stale) for (const tab of stale.tabs) {
        if (tab.textDraft) parkedTextDrafts.set(tab.path, tab.textDraft);
        sleepTab(tab);
        tab.pane?.remove();
        removePageHost(tab);
      }
      state.threads.delete(draftKey);
      draftKey = Symbol('draft');
    }
    state.view = view;
    state.threadId = threadId;
    if (!isOpen() && !state.wantOpen) return;
    threadState();
    renderTabStrip();
    revealActiveTab();
    renderBody();
    const tab = activeTab();
    if (tab?.pane && (tab.kind === 'outputs' || tab.kind === 'diff')) tab.pane.scrollTop = tab.scroll || 0;
    enforceBudget();
  }

  function tabKind() {
    const tab = activeTab();
    if (!tab) return 'outputs';
    return tab.kind === 'url' ? 'browser' : tab.kind;
  }

  function previewPath() {
    const tab = activeTab();
    return tab && tab.kind === 'file' ? tab.path : null;
  }

  /** Remove every box the panel owns; called when the composer's list is sent. */
  function clearWebAnnotations() {
    for (const ts of state.threads.values()) {
      for (const tab of ts.tabs) if (tab.kind === 'url') clearWebBox(tab);
    }
  }

  /** The composer card was deleted: take its box off the page too. */
  function removeWebAnnotation(id) {
    for (const ts of state.threads.values()) {
      for (const tab of ts.tabs) if (tab.kind === 'url') removeWebBox(tab, id);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const newTab = $('btn-new-tab');
    if (newTab) newTab.addEventListener('click', () => openBrowser(''));
    const expandBtn = $('btn-browser-expand');
    if (expandBtn) {
      expandBtn.innerHTML = icon('expand');
      expandBtn.addEventListener('click', () => toggleExpanded(activeTab()));
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !expandedId || e.isComposing || document.querySelector('.file-preview:not(.embedded)')) return;
      e.preventDefault();
      e.stopPropagation();
      toggleExpanded(pageHosts.get(expandedId)?.tab);
    }, true);
    const strip = $('panel-tabstrip');
    if (strip) bindTabStrip(strip);
    let open = false;
    try { open = localStorage.getItem(OPEN_KEY) === '1'; } catch (_) {}
    if (open) {
      state.wantOpen = true;
      setTimeout(() => { if (!isOpen()) show(); }, 0);
    }
    updateToggleButton();
  });

  api.on.browserOpenTab(({ url, guestId, localPreview }) => {
    if (guestId == null && localPreview && isLocalPreviewUrl(url)) return openBrowser(url);
    for (const [key, ts] of state.threads) {
      const owner = ts.tabs.find((tab) => {
        try { return tab.live && tab.live.webview && tab.live.webview.getWebContentsId() === guestId; }
        catch (_) { return false; }
      });
      if (!owner) continue;
      return openBrowserForThread(key, url, true);
    }
  });

  api.on.browserAgentOpen?.((payload) => openAgentTab(payload || {}));
  api.on.browserAgentActivate?.(({ threadId, tabId, background } = {}) => {
    const ts = state.threads.get(threadId);
    const tab = ts && ts.tabs.find((t) => t.id === tabId && t.kind === 'url');
    if (!tab) return;
    tab.agentBound = true;
    releaseAgentBounds(ts, tab);
    tab.keepAlive = true;
    tab.threadId = threadId;
    tab.sleeping = false;
    const pane = paneFor(tab);
    pane.hidden = false;
    if (!tab.live) renderUrlPane(tab, pane);
    if (!background && followsAgent(ts)) ts.active = tab.id;
    if (state.threadId === threadId) {
      renderTabStrip();
      revealActiveTab();
      if (isOpen()) renderBody();
    }
    schedulePageSync();
    reportAgentTabsNow();
  });
  api.on.browserAgentBusy?.(({ threadId, busy, release } = {}) => {
    if (threadId) {
      // Main sends the thread's aggregate busy state, so one busy unit per thread.
      if (busy) agentBusyThreads.set(threadId, 1);
      else agentBusyThreads.delete(threadId);
      if (release) releaseThreadBounds(threadId);
      else holdThreadBounds(threadId, busy);
      if (!busy) for (const tab of state.threads.get(threadId)?.tabs || []) hideActivity(tab, 1600);
    } else {
      // Legacy calls without a thread keep the old counter behavior.
      legacyAgentBusy = Math.max(0, legacyAgentBusy + (busy ? 1 : -1));
    }
    updateAgentBusy();
    updateToggleButton();
    if (!agentBusy) setTimeout(restoreUserFocus, 0);
  });
  api.on.browserAgentActivity?.((payload) => showActivity(payload));
  // The user pressed inside a page: the keyboard belongs there from now on.
  api.on.browserAgentUserInput?.(() => { lastUserFocus = null; });
  // capturePage only sees what is on screen: show the whole page for one shot.
  api.on.browserAgentCapture?.(({ guestId, active } = {}) => {
    for (const { tab } of pageHosts.values()) {
      if (guestIdOf(tab) !== guestId || !tab.live) continue;
      const { holder, viewport } = tab.live;
      if (active) tab.capturing = { left: holder.scrollLeft, top: holder.scrollTop };
      const back = tab.capturing;
      if (!active) tab.capturing = null;
      viewport.layout();
      if (!active && back) holder.scrollTo({ ...back, behavior: 'instant' });
    }
  });
  api.on.browserAgentRefocus?.(({ pressing } = {}) => {
    if (!agentBusy) return;
    // A known agent press needn't wait for a possible user mouseDown IPC.
    if (pressing && restoreUserFocus()) return;
    setTimeout(() => { if (agentBusy) restoreUserFocus(); }, 20);
  });
  api.on.browserAgentClose?.(({ threadId, tabId } = {}) => {
    const ts = state.threads.get(threadId);
    const tab = ts && ts.tabs.find((t) => t.id === tabId && t.agent);
    if (tab) dropTab(ts, tab);
  });
  document.addEventListener('cocode:active-thread', (e) => {
    const id = e.detail && e.detail.id;
    api.browserAgent?.setActiveThread(id || '').catch(() => {});
  });

  window.Panel = {
    openOutputs, openProjectFiles, openDiff, openSideChat, openBrowser, openFileInBrowser, close, toggle, refresh, follow,
    isOpen, tab: tabKind, previewPath, clearWebAnnotations, removeWebAnnotation, resolveAddress, browserInputDelay
  };
})();
