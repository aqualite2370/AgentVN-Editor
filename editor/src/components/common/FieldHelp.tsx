import { HelpCircle } from "lucide-react";
import { translateField } from "../../utils/fieldTranslations";

interface FieldHelpProps {
  field: string;
  helpKey?: string;
}

export function FieldHelp({ field, helpKey = `field.${field}` }: FieldHelpProps) {
  const label = translateField(field);
  return (
    <span className="field-help" aria-label={label} data-help-key={helpKey}>
      <HelpCircle size={14} />
    </span>
  );
}
