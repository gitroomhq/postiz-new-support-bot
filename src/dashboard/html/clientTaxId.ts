import { TAX_TYPE_DATA, pickTaxType } from "../../bot/billing/taxIds";

// Client module: the "taxids" dialog input. One line per tax ID, the number
// first and its type beside it. The type fills itself in from the number and
// the dialog's country until somebody picks one; the picker is a searchable
// list of every type, the billing country's own on top.
//
// pickTaxType is the server's own function, embedded as source.

export const clientTaxId = `
D.TAX = ${JSON.stringify(TAX_TYPE_DATA).replace(/</g, "\\u003c")};
D.pickTaxType = ${pickTaxType.toString()};

D.taxType = function (value) {
  for (var i = 0; i < D.TAX.types.length; i++) if (D.TAX.types[i].value === value) return D.TAX.types[i];
  return value ? { value: value, label: value.replace(/_/g, " ").toUpperCase(), example: "", shape: "" } : null;
};

// The type to show before there is a number to read.
D.taxCountryType = function (country) {
  if (D.TAX.euBody[country]) return "eu_vat";
  return (D.TAX.byCountry[country] || [""])[0];
};

D.taxSearch = function (query, country) {
  var own = (D.TAX.euBody[country] ? ["eu_vat"] : []).concat(D.TAX.byCountry[country] || []);
  var words = query.toLowerCase().split(/[\\s,]+/).filter(Boolean);
  var fold = function (s) { return s.toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, ""); };
  var hits = D.TAX.types.filter(function (t) {
    var hay = fold(t.label + " " + t.value + " " + t.value.replace(/_/g, " "));
    return words.every(function (w) { return hay.indexOf(fold(w)) >= 0; });
  });
  var mine = own.map(D.taxType).filter(function (t) { return hits.indexOf(t) >= 0; });
  return mine.concat(hits.filter(function (t) { return mine.indexOf(t) < 0; }));
};

D.taxSeq = 0;
D.taxTypeBox = function (country, onPick) {
  var box = D.el("div", "taxtype");
  var input = document.createElement("input");
  var list = D.el("div", "taxlist");
  var current = "", shown = [], active = -1;
  list.id = "taxlist_" + (++D.taxSeq);
  list.setAttribute("role", "listbox");
  list.hidden = true;
  input.type = "text"; input.autocomplete = "off"; input.spellcheck = false;
  input.placeholder = "Country or type";
  input.setAttribute("aria-label", "Type");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("data-col", "type");
  box.appendChild(input); box.appendChild(list);

  var set = function (value) {
    current = value || "";
    var t = D.taxType(current);
    input.value = t ? t.label : "";
    input.title = input.value;
    input.setAttribute("data-value", current);
  };
  var place = function () {
    // Fixed, so the dialog's own scrolling does not cut the list off.
    var r = input.getBoundingClientRect();
    var below = window.innerHeight - r.bottom - 12, above = r.top - 12;
    var up = below < 200 && above > below;
    var width = Math.min(Math.max(r.width, 340), window.innerWidth - 16);
    list.style.width = width + "px";
    list.style.left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) + "px";
    list.style.maxHeight = Math.min(280, up ? above : below) + "px";
    list.style.top = up ? "auto" : (r.bottom + 4) + "px";
    list.style.bottom = up ? (window.innerHeight - r.top + 4) + "px" : "auto";
  };
  var mark = function (i) {
    active = i;
    Array.prototype.forEach.call(list.children, function (o, n) { o.classList.toggle("on", n === i); });
    var on = list.children[i];
    if (on && on.id) { input.setAttribute("aria-activedescendant", on.id); on.scrollIntoView({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
  };
  var close = function () {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    window.removeEventListener("resize", place);
    window.removeEventListener("scroll", place, true);
  };
  var draw = function (query) {
    shown = D.taxSearch(query, country());
    list.textContent = "";
    shown.forEach(function (t, i) {
      var o = D.el("div", "taxopt");
      o.id = list.id + "_" + i;
      o.setAttribute("role", "option");
      o.setAttribute("aria-selected", t.value === current ? "true" : "false");
      o.appendChild(D.el("span", null, t.label));
      o.appendChild(D.el("span", "taxex", t.example));
      // mousedown, before the input's blur closes the list
      o.addEventListener("mousedown", function (e) { e.preventDefault(); pick(i); });
      list.appendChild(o);
    });
    if (!shown.length) list.appendChild(D.el("div", "taxnone", "No match"));
    if (list.hidden) {
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      window.addEventListener("resize", place);
      window.addEventListener("scroll", place, true);
    }
    place();
    var at = query ? 0 : shown.map(function (t) { return t.value; }).indexOf(current);
    mark(shown.length ? Math.max(0, at) : -1);
  };
  var pick = function (i) {
    if (!shown[i]) return;
    set(shown[i].value);
    close();
    onPick();
  };
  input.addEventListener("focus", function () { input.select(); });
  input.addEventListener("click", function () { if (list.hidden) draw(""); });
  input.addEventListener("input", function () { draw(input.value); });
  input.addEventListener("blur", function () { close(); set(current); });
  input.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.hidden) { draw(""); return; }
      if (shown.length) mark((active + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (e.key === "Enter" && !list.hidden) {
      e.preventDefault();
      pick(active);
    } else if (e.key === "Escape" && !list.hidden) {
      // Closes the list, not the dialog around it.
      e.preventDefault(); e.stopPropagation();
      close(); set(current);
    }
  });
  return { el: box, set: set, get: function () { return current; } };
};

D.taxRow = function (inp, list, addBtn, value) {
  var single = inp.max === 1;
  var row = D.el("div", "taxrow" + (single ? " single" : ""));
  var num = document.createElement("input");
  num.type = "text"; num.autocomplete = "off"; num.spellcheck = false; num.maxLength = 40;
  num.className = "mono";
  num.setAttribute("aria-label", "Number");
  num.setAttribute("data-col", "value");
  num.value = value ? value.value : "";
  var countryEl = D.q("mi_" + inp.countryKey);
  var country = function () { return countryEl ? countryEl.value : ""; };
  // A saved tax ID keeps its type while the number still fits it; a new one
  // follows the number and the country; a picked type stays.
  var saved = !!value, picked = false;
  var example = function () { var t = D.taxType(type.get()); num.placeholder = t ? t.example : ""; };
  var type = D.taxTypeBox(country, function () { picked = true; example(); });
  var follow = function () {
    if (picked) return;
    if (saved) {
      if (num.value.trim() === value.value || !num.value.trim()) { type.set(value.type); example(); return; }
      var t = D.taxType(value.type);
      var bare = num.value.toUpperCase().replace(/[^0-9A-Z&\\u00d1]/g, "");
      if (t.shape && new RegExp("^(" + t.shape + ")$").test(bare)) { type.set(value.type); example(); return; }
    }
    type.set(D.pickTaxType(num.value, country(), D.TAX) || (saved ? value.type : D.taxCountryType(country())));
    example();
  };
  num.addEventListener("input", follow);
  if (countryEl) countryEl.addEventListener("change", follow);
  row.appendChild(num); row.appendChild(type.el);
  if (!single) {
    var rm = document.createElement("button");
    rm.type = "button"; rm.className = "btn sm"; rm.textContent = "Remove";
    rm.addEventListener("click", function () {
      row.remove();
      addBtn.hidden = list.children.length >= inp.max;
    });
    row.appendChild(rm);
  }
  list.appendChild(row);
  if (addBtn) addBtn.hidden = list.children.length >= inp.max;
  follow();
  return num;
};

D.renderTaxIds = function (inp, box) {
  var list = D.el("div", "mrows"); list.id = "mi_" + inp.key;
  box.appendChild(list);
  var values = inp.value || [];
  if (inp.max === 1) { D.taxRow(inp, list, null, values[0] || null); return; }
  var addBtn = document.createElement("button");
  addBtn.type = "button"; addBtn.className = "btn sm"; addBtn.textContent = "Add tax ID";
  addBtn.addEventListener("click", function () { D.taxRow(inp, list, addBtn, null).focus(); });
  box.appendChild(addBtn);
  values.forEach(function (v) { D.taxRow(inp, list, addBtn, v); });
};

D.readTaxIds = function (list) {
  return Array.prototype.map.call(list.children, function (row) {
    return {
      type: row.querySelector("[data-col=type]").getAttribute("data-value") || "",
      value: row.querySelector("[data-col=value]").value
    };
  });
};
`;
