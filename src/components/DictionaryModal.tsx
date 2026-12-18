import React, { useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Download,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  CATEGORY_LABELS,
  DictionaryCategory,
  DictionaryRule,
} from '../data/railwayDictionary';
import { generateId } from '../storage/db';
import { applyRailwayCorrection } from '../utils/railwayCorrector';

interface DictionaryModalProps {
  rules: DictionaryRule[];
  onChangeRules: (next: DictionaryRule[]) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export const DictionaryModal: React.FC<DictionaryModalProps> = ({
  rules,
  onChangeRules,
  onClose,
  onNotify,
}) => {
  const [category, setCategory] = useState<'all' | DictionaryCategory>('all');
  const [query, setQuery] = useState('');
  const [newTerm, setNewTerm] = useState('');
  const [newPatterns, setNewPatterns] = useState('');
  const [testInput, setTestInput] = useState(
    'сто сорок второй километр пикет третий по пэ ша уширение плюс шесть миллиметров по пэ шэ вэ износ восемь миллиметров выблеск в стыке эр 65 записать в пу 28'
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filteredRules = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rules.filter((r) => {
      if (category !== 'all' && r.category !== category) return false;
      if (!q) return true;
      return (
        r.replacement.toLowerCase().includes(q) ||
        r.patterns.some((p) => p.toLowerCase().includes(q)) ||
        (r.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [rules, category, query]);

  const testResult = useMemo(
    () => applyRailwayCorrection(testInput, rules),
    [testInput, rules]
  );

  const handleAddRule = (e: React.FormEvent) => {
    e.preventDefault();
    const replacement = newTerm.trim();
    const patterns = newPatterns
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (!replacement || patterns.length === 0) {
      onNotify('Заполните правильный термин и хотя бы один вариант, как его слышит диктовка');
      return;
    }

    const rule: DictionaryRule = {
      id: `custom-${generateId()}`,
      replacement,
      patterns,
      category: 'custom',
      description: 'Добавлено вручную',
      enabled: true,
      isCustom: true,
    };

    onChangeRules([rule, ...rules]);
    setNewTerm('');
    setNewPatterns('');
    onNotify(`Термин «${replacement}» добавлен в словарь`);
  };

  const handleToggle = (id: string) => {
    onChangeRules(
      rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r))
    );
  };

  const handleDelete = (id: string) => {
    onChangeRules(rules.filter((r) => r.id !== id));
    onNotify('Термин удалён');
  };

  const handleExport = () => {
    const customRules = rules.filter((r) => r.isCustom);
    const payload = JSON.stringify(
      { version: 1, exportedAt: new Date().toISOString(), customRules },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'puteyskiy-slovar.json';
    a.click();
    URL.revokeObjectURL(url);
    onNotify(`Экспортировано своих терминов: ${customRules.length}`);
  };

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const incoming: DictionaryRule[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.customRules)
          ? parsed.customRules
          : [];
      const valid = incoming
        .filter((r) => r && typeof r.replacement === 'string' && Array.isArray(r.patterns))
        .map((r) => ({
          id: `custom-${generateId()}`,
          replacement: r.replacement.trim(),
          patterns: r.patterns.map((p: unknown) => String(p).trim()).filter(Boolean),
          category: 'custom' as const,
          description: r.description || 'Импортировано',
          enabled: true,
          isCustom: true,
        }))
        .filter((r) => r.replacement && r.patterns.length > 0);

      if (valid.length === 0) {
        onNotify('В файле не найдено терминов');
        return;
      }
      onChangeRules([...valid, ...rules]);
      onNotify(`Импортировано терминов: ${valid.length}`);
    } catch {
      onNotify('Не удалось прочитать файл словаря');
    } finally {
      e.target.value = '';
    }
  };

  const categories: Array<'all' | DictionaryCategory> = [
    'all',
    'custom',
    'instruments',
    'coordinates',
    'turnouts',
    'rails',
    'geometry',
    'fasteners',
    'isso',
    'roadbed',
    'safety',
  ];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">
            <BookOpen size={19} />
            Путейский словарь ({rules.filter((r) => r.enabled).length})
          </h3>
          <div className="icon-actions">
            <button className="icon-btn" onClick={handleExport} title="Экспорт своего словаря">
              <Download size={17} />
            </button>
            <button
              className="icon-btn"
              onClick={() => fileInputRef.current?.click()}
              title="Импорт словаря"
            >
              <Upload size={17} />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json"
              style={{ display: 'none' }}
              onChange={handleImport}
            />
            <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {/* Add custom rule form */}
          <form className="card-box" onSubmit={handleAddRule}>
            <h4>Добавить свой термин или станцию</h4>
            <label className="field-label">
              Как писать правильно
              <input
                className="text-input"
                placeholder="Например: ПШ-1520 или ст. Сиверская"
                value={newTerm}
                onChange={(e) => setNewTerm(e.target.value)}
              />
            </label>
            <label className="field-label">
              Ошибки диктовки (через запятую)
              <input
                className="text-input"
                placeholder="Например: пеша 1520, сиверский, северская"
                value={newPatterns}
                onChange={(e) => setNewPatterns(e.target.value)}
              />
            </label>
            <button type="submit" className="btn-primary" style={{ height: 42 }}>
              <Plus size={18} />
              Добавить в словарь
            </button>
          </form>

          {/* Interactive test sandbox */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Sparkles size={15} />
              Проверка автокорректора
            </h4>
            <input
              className="text-input"
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              placeholder="Введите фразу с ошибками диктовки..."
            />
            <div className="clip-transcript">
              <strong>Результат:</strong> {testResult.text || '—'}
            </div>
          </div>

          {/* Search & Category filter */}
          <div style={{ position: 'relative' }}>
            <Search
              size={16}
              style={{
                position: 'absolute',
                left: 12,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-muted)',
              }}
            />
            <input
              className="text-input"
              style={{ paddingLeft: 36 }}
              placeholder="Поиск по словарю (ПШ, ПШВ, остряк...)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="pills-row">
            {categories.map((cat) => (
              <button
                key={cat}
                className={`filter-pill ${category === cat ? 'active' : ''}`}
                onClick={() => setCategory(cat)}
              >
                {cat === 'all' ? 'Все' : CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          {/* Rules list */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filteredRules.map((rule) => (
              <div key={rule.id} className="rule-row">
                <div className="rule-main">
                  <div className="rule-term">
                    <span>{rule.replacement}</span>
                    {rule.isCustom && <span className="note-pill">свой</span>}
                  </div>
                  {rule.description && (
                    <div className="rule-patterns" style={{ color: 'var(--text)' }}>
                      {rule.description}
                    </div>
                  )}
                  <div className="rule-patterns">
                    Исправляет: {rule.patterns.join(', ')}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {rule.isCustom && (
                    <button
                      className="icon-btn danger"
                      onClick={() => handleDelete(rule.id)}
                      title="Удалить"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`switch ${rule.enabled ? 'on' : ''}`}
                    onClick={() => handleToggle(rule.id)}
                    aria-label={`Переключить правило ${rule.replacement}`}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
